// Reads the bank rows that count in the budget and cuts them into category slices. Reads only; never takes the books lock.
import { prisma } from '../db';
import { booksEnabled } from '../books/service.ts';
import { budgetRows, sliceRows } from './rows.ts';
import { getPrefs } from './prefs.ts';
import type { AssignIn, BudgetRow, CatKind, CategoryRow, LimitRow, LoadMeta, Slice, Source } from './types.ts';

const CHUNK = 500;

async function inChunks<T, R>(ids: number[], fn: (part: number[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(...(await fn(ids.slice(i, i + CHUNK))));
  return out;
}

export async function loadSlices(userId: number, opts: { from?: string; to?: string } = {}): Promise<{ rows: BudgetRow[]; slices: Slice[]; categories: CategoryRow[]; limits: LimitRow[]; meta: LoadMeta }> {
  const mode = (await booksEnabled(userId)) ? 'links' : 'all';
  const prefs = await getPrefs(userId);
  const accounts = (await prisma.bankAccount.findMany({ where: { userId, hidden: false }, select: { id: true, name: true, kind: true } }))
    .filter(a => !prefs.skipAccounts.includes(a.id) && (mode === 'links' || a.kind !== 'investment'));
  const accountIds = accounts.map(a => a.id);
  const onAccounts = { userId, bankAccountId: { in: accountIds }, matchStatus: { not: 'ignored' } };

  const txns = await prisma.bankTransaction.findMany({
    where: { ...onAccounts, pending: false, ...(opts.from || opts.to ? { postedDate: { ...(opts.from ? { gte: opts.from } : {}), ...(opts.to ? { lte: opts.to } : {}) } } : {}) },
    select: { id: true, bankAccountId: true, postedDate: true, amountCents: true, description: true, pending: true, matchStatus: true },
  });
  const links = mode === 'links'
    ? await inChunks(txns.map(t => t.id), part => prisma.bankMatch.findMany({ where: { userId, kind: 'personal', txnId: { in: part } }, select: { txnId: true, amountCents: true } }))
    : [];
  const rows = budgetRows(txns, links, mode);

  const assignRows = await inChunks(rows.map(r => r.txnId), part => prisma.budgetTxn.findMany({ where: { userId, txnId: { in: part } }, orderBy: { id: 'asc' } }));
  const assigns: AssignIn[] = assignRows.map(a => ({ id: a.id, txnId: a.txnId, categoryId: a.categoryId, amountCents: a.amountCents, source: a.source as Source }));

  const categories: CategoryRow[] = (await prisma.budgetCategory.findMany({ where: { userId }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] })).map(c => ({
    id: c.id, groupName: c.groupName, name: c.name, kind: c.kind as CatKind, sort: c.sort, rolloverFrom: c.rolloverFrom, archived: c.archivedAt != null, aliases: parseAliases(c.aliases),
  }));
  const limits: LimitRow[] = (await prisma.budgetLimit.findMany({ where: { userId } })).map(l => ({ categoryId: l.categoryId, month: l.month, limitCents: l.limitCents }));

  const pending = await prisma.bankTransaction.aggregate({ where: { ...onAccounts, pending: true }, _count: { _all: true }, _sum: { amountCents: true } });
  const unreviewedCount = mode === 'links'
    ? await prisma.bankTransaction.count({ where: { ...onAccounts, pending: false, matchStatus: { in: ['unmatched', 'suggested'] } } })
    : null;
  const firstDate = rows.reduce<string | null>((m, r) => (m == null || r.date < m ? r.date : m), null);

  return {
    rows, slices: sliceRows(rows, assigns), categories, limits,
    meta: { mode, pendingCount: pending._count._all, pendingCents: pending._sum.amountCents ?? 0, unreviewedCount, firstDate, accountNames: Object.fromEntries(accounts.map(a => [a.id, a.name])) },
  };
}

function parseAliases(raw: string): string[] {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
}
