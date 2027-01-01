// Month page, limits and trends. Reads the bank rows and writes only BudgetLimit (plus its audit row); takes no lock itself.
import { prisma } from '../db';
import { PrismaStore } from '../books/prismaStore.ts';
import { firstDayOf, lastDayOfMonth, laDay, monthOf, MONTH_RE } from '../books/dates.ts';
import { ORDER_LINK_KINDS } from '../books/bank/orderLinks.ts';
import { BudgetError } from './api.ts';
import { getBills } from './billsService.ts';
import { ensureSeed } from './categories.ts';
import { inChunks, loadSlices } from './load.ts';
import { limitLookup, monthSummary, suggestLimits } from './month.ts';
import { getPrefs } from './prefs.ts';
import { resellMemo } from './resell.ts';
import { trends, type TrendsPayload } from './trends.ts';
import { yearPlan, type YearPayload } from './year.ts';
import type { LimitPutIn, MonthPayload, Slice, TxnListRow } from './types.ts';

export async function getMonthPayload(userId: number, month: string, today: string = laDay(new Date())): Promise<MonthPayload> {
  await ensureSeed(userId);
  const { slices, categories, limits, meta } = await loadSlices(userId, { business: true });
  const core = monthSummary({ slices, categories, limits, month, today });
  // Books on only; shown beside the totals, never added to them.
  const reselling = meta.mode === 'links'
    ? resellMemo(await new PrismaStore().ledgerLines(userId, { from: firstDayOf(month), to: lastDayOfMonth(month) }), month)
    : null;
  return {
    ...core, mode: meta.mode, hasData: meta.firstDate != null, firstDataMonth: meta.firstDate ? monthOf(meta.firstDate) : null,
    pending: { count: meta.pendingCount, cents: meta.pendingCents }, unreviewed: meta.unreviewedCount, reselling,
  };
}

/** shortcut: the Transactions tab gets every charge at once and searches them in the browser; page it on the server past this many. */
const MAX_LISTED = 5000;

/** One month, a stretch of days, or everything when only a store key is given. */
export async function listTxns(userId: number, q: { month?: string; from?: string; to?: string; categoryId?: number; uncategorised?: boolean; key?: string; hidden?: boolean }): Promise<TxnListRow[]> {
  if (q.categoryId != null && !(await prisma.budgetCategory.findFirst({ where: { id: q.categoryId, userId }, select: { id: true } }))) throw new BudgetError(404, 'not found');
  const { rows, slices, categories, meta } = await loadSlices(userId, { ...(q.month ? { from: firstDayOf(q.month), to: lastDayOfMonth(q.month) } : { from: q.from, to: q.to }), hidden: q.hidden, open: q.hidden, business: q.hidden });
  const names = new Map(categories.map(c => [c.id, c.name]));
  const parts = new Map<number, Slice[]>();
  for (const s of slices) parts.set(s.txnId, [...(parts.get(s.txnId) ?? []), s]);
  const found = rows
    .filter(r => (q.key == null || r.key === q.key)
      && (q.categoryId == null && !q.uncategorised
        || parts.get(r.txnId)?.some(s => (q.categoryId != null && s.categoryId === q.categoryId) || (q.uncategorised && s.categoryId == null))))
    .sort((a, b) => b.date.localeCompare(a.date) || b.txnId - a.txnId)
    .slice(0, q.from ? MAX_LISTED : 500);
  // Books keeps the order behind a personal charge as the link's refId (0 when there is none).
  const links = await inChunks(found.map(r => r.txnId), ids => prisma.bankMatch.findMany({ where: { userId, kind: { in: ORDER_LINK_KINDS }, txnId: { in: ids } }, select: { txnId: true, refId: true, kind: true, amountCents: true } }));
  const own = new Map<number, number>();
  for (const l of links) if (l.kind === 'personal') own.set(l.txnId, (own.get(l.txnId) ?? 0) + l.amountCents);
  const bought = new Map((await inChunks([...new Set(links.filter(l => l.refId > 0).map(l => l.refId))], ids => prisma.order.findMany({ where: { userId, id: { in: ids } }, select: { id: true, itemDescription: true } }))).map(o => [o.id, o.itemDescription]));
  const items = new Map<number, Set<string>>();
  for (const l of links) { const d = l.refId > 0 && bought.get(l.refId); if (d) items.set(l.txnId, (items.get(l.txnId) ?? new Set()).add(d)); }
  const { halfStores } = await getPrefs(userId);
  return found
    .map(r => ({
      txnId: r.txnId, key: r.key, date: r.date, bankDate: r.bankDate, desc: r.desc, bankDesc: r.bankDesc, items: [...(items.get(r.txnId) ?? [])].join(', ') || null, note: r.note, reviewed: r.reviewed, hidden: r.hidden, inBooks: r.booksCat != null, open: r.open === true, businessCents: meta.mode === 'links' && !r.open && r.booksCat == null ? Math.abs(r.amountCents) - (own.get(r.txnId) ?? 0) : 0, half: r.half, sharedCents: r.sharedCents, coveredCents: r.coveredCents, halfStore: halfStores.includes(r.key), accountName: meta.accountNames[r.accountId] ?? '', amountCents: r.amountCents, countedCents: r.countedCents,
      parts: (parts.get(r.txnId) ?? []).map(s => ({ categoryId: s.categoryId, categoryName: s.categoryId == null ? null : names.get(s.categoryId) ?? null, cents: s.cents, source: s.source, hidden: s.hidden, date: s.date })),
    }));
}

export async function getLimits(userId: number, month: string): Promise<{ categoryId: number; standingCents: number | null; overrideCents: number | null }[]> {
  const rows = await prisma.budgetLimit.findMany({ where: { userId } });
  const lim = limitLookup(rows);
  return [...new Set(rows.map(r => r.categoryId))]
    .map(id => ({ categoryId: id, standingCents: lim.usual(id, month), overrideCents: lim.own(id, month) }))
    .filter(l => l.standingCents != null || l.overrideCents != null);
}

/** All or nothing, so moving money between two categories can never save only one half. */
export async function putLimits(userId: number, changes: LimitPutIn[]): Promise<void> {
  for (const { month, limitCents } of changes) {
    if (month !== '' && !MONTH_RE.test(month.replace(/\+$/, ''))) throw new BudgetError(400, 'month must be empty, YYYY-MM or YYYY-MM+');
    if (limitCents != null && (!Number.isInteger(limitCents) || limitCents < 0 || limitCents > 100_000_000)) throw new BudgetError(400, 'limit must be a whole number of cents, from 0 to 100000000');
  }
  const ids = [...new Set(changes.map(c => c.categoryId))];
  if (await prisma.budgetCategory.count({ where: { id: { in: ids }, userId } }) !== ids.length) throw new BudgetError(404, 'not found');
  const rows = await prisma.budgetLimit.findMany({ where: { userId, categoryId: { in: ids } } });
  const before = new Map(rows.map(l => [`${l.categoryId}|${l.month}`, l.limitCents]));
  // "From this month on" equal to what already holds needs no row. An empty one stops an earlier limit (-1).
  const store = ({ categoryId, month, limitCents }: LimitPutIn): number | null => {
    if (!month.endsWith('+')) return limitCents;
    const held = limitLookup(rows.filter(l => l.month < month)).usual(categoryId, month.slice(0, 7));
    return limitCents === held ? null : limitCents ?? -1;
  };
  await prisma.$transaction(changes.map(c => ({ ...c, limitCents: store(c) })).flatMap(({ categoryId, month, limitCents }) => [
    limitCents == null
      ? prisma.budgetLimit.deleteMany({ where: { userId, categoryId, month } })
      : prisma.budgetLimit.upsert({ where: { categoryId_month: { categoryId, month } }, create: { userId, categoryId, month, limitCents }, update: { limitCents } }),
    prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'budget_limit', entity: 'BudgetLimit', entityId: String(categoryId), before: JSON.stringify({ month, limitCents: before.get(`${categoryId}|${month}`) ?? null }), after: JSON.stringify({ month, limitCents }) } }),
  ]));
}

export const putLimit = (userId: number, categoryId: number, month: string, limitCents: number | null) => putLimits(userId, [{ categoryId, month, limitCents }]);

export async function suggestAndApply(userId: number, apply: boolean): Promise<{ suggestions: { categoryId: number; name: string; currentCents: number | null; suggestedCents: number; medianCents: number; monthsUsed: number }[]; applied: number }> {
  const { slices, categories } = await loadSlices(userId);
  const today = laDay(new Date()), lim = limitLookup(await prisma.budgetLimit.findMany({ where: { userId } }));
  const names = new Map(categories.map(c => [c.id, c.name]));
  const suggestions = suggestLimits({ slices, categories, today })
    .map(s => ({ categoryId: s.categoryId, name: names.get(s.categoryId) ?? '', currentCents: lim.usual(s.categoryId, today.slice(0, 7)), suggestedCents: s.suggestedCents, medianCents: s.medianCents, monthsUsed: s.monthsUsed }));
  let applied = 0;
  // An existing limit is never changed by a suggestion.
  if (apply) for (const s of suggestions) if (s.currentCents == null) { await putLimit(userId, s.categoryId, `${today.slice(0, 7)}+`, s.suggestedCents); applied++; }
  return { suggestions, applied };
}

export async function getTrends(userId: number, months: number): Promise<TrendsPayload> {
  const { slices, categories } = await loadSlices(userId);
  return trends({ slices, categories, today: laDay(new Date()), months });
}

export async function getYear(userId: number, year: number, today: string = laDay(new Date())): Promise<YearPayload> {
  await ensureSeed(userId);
  const { slices, categories, limits } = await loadSlices(userId);
  const { bills } = await getBills(userId, today);
  return yearPlan({ slices, categories, limits, bills, year, today });
}
