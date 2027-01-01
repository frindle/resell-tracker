// Pure month math: totals, limits, rollover, pace and suggested limits. No database.
import { monthOf } from '../books/dates.ts';
import { dayOfMonth, daysInMonth, monthsBetween, prevMonth } from './dates.ts';
import type { CategoryRow, LimitRow, MonthCat, MonthCore, Slice } from './types.ts';

const RANK = { over: 0, ahead: 1, ok: 2, none: 3 } as const;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** A category's limits by month: `own` is set for that month only, `usual` is the newest "from this month on" at or before it. */
export function limitLookup(limits: LimitRow[]) {
  const own = new Map(limits.map(l => [`${l.categoryId}|${l.month}`, l.limitCents]));
  const usual = new Map<number, LimitRow[]>();
  for (const l of limits) if (l.month === '' || l.month.endsWith('+')) usual.set(l.categoryId, [...(usual.get(l.categoryId) ?? []), l]);
  for (const list of usual.values()) list.sort((a, b) => (a.month < b.month ? 1 : -1));
  const at = {
    own: (id: number, m: string): number | null => own.get(`${id}|${m}`) ?? null,
    usual: (id: number, m: string): number | null => {
      const c = usual.get(id)?.find(l => l.month <= `${m}+`)?.limitCents;
      return c == null || c < 0 ? null : c;
    },
  };
  return { ...at, of: (id: number, m: string) => at.own(id, m) ?? at.usual(id, m) };
}

export function rolloverCarry(p: { rolloverFrom: string | null; month: string; limitFor: (m: string) => number | null; spentFor: (m: string) => number }): number {
  if (p.rolloverFrom == null || p.rolloverFrom >= p.month) return 0;
  let from = p.month;
  for (let i = 0; i < 12; i++) from = prevMonth(from);
  let carry = 0;
  for (const m of monthsBetween(p.rolloverFrom > from ? p.rolloverFrom : from, prevMonth(p.month))) {
    const limit = p.limitFor(m);
    if (limit != null) carry = Math.max(0, carry + limit - p.spentFor(m));
  }
  return carry;
}

/** Running total of spending per day, by the same rules as spendCents: the last value is the month's spendCents. A row dated after `days` counts on the last day. */
function runningSpend(slices: Slice[], catById: Map<number, CategoryRow>, month: string, days: number): number[] {
  const out = new Array<number>(days).fill(0);
  if (days) for (const s of slices) {
    if (monthOf(s.date) !== month) continue;
    if (s.categoryId == null ? s.cents < 0 : catById.get(s.categoryId)?.kind === 'spending') out[Math.min(dayOfMonth(s.date), days) - 1] -= s.cents;
  }
  for (let d = 1; d < days; d++) out[d] += out[d - 1];
  return out;
}

/** A first-data month that starts after the 7th is a part month. */
const isFullMonth = (first: string, m: string) => m > monthOf(first) || (m === monthOf(first) && dayOfMonth(first) <= 7);
const firstDate = (slices: Slice[]) => slices.reduce((m, s) => (s.date < m ? s.date : m), slices[0].date);

/** Spending so far against the same day last month, and where the month ends if its remaining days go like last month's did. */
export function pace(r: MonthCore['running']): { vsLastCents: number; endCents: number } | null {
  if (!r.last || !r.now.length) return null;
  const now = r.now[r.now.length - 1];
  const then = r.last[Math.min(r.now.length, r.last.length) - 1];
  return { vsLastCents: now - then, endCents: now + r.last[r.last.length - 1] - then };
}

export function monthSummary(i: { slices: Slice[]; categories: CategoryRow[]; limits: LimitRow[]; month: string; today: string }): MonthCore {
  const { month, today } = i;
  const isCurrent = monthOf(today) === month;
  const isFuture = month > monthOf(today);
  const dim = daysInMonth(month);
  const dom = isCurrent ? dayOfMonth(today) : isFuture ? 0 : dim;
  const catById = new Map(i.categories.map(c => [c.id, c]));
  const lim = limitLookup(i.limits), limitFor = lim.of;
  const spentIn = (id: number, m: string) => -sum(i.slices.filter(s => s.categoryId === id && monthOf(s.date) === m).map(s => s.cents));

  const inMonth = i.slices.filter(s => monthOf(s.date) === month);
  const uncategorised = { outCents: 0, outCount: 0, inCents: 0, inCount: 0 };
  let excludedCents = 0;
  const per = new Map<number, { cents: number; txns: Set<number> }>();
  for (const s of inMonth) {
    if (s.categoryId == null) {
      if (s.cents < 0) { uncategorised.outCents -= s.cents; uncategorised.outCount++; } else { uncategorised.inCents += s.cents; uncategorised.inCount++; }
      continue;
    }
    const c = catById.get(s.categoryId);
    if (!c) continue;
    if (c.kind === 'excluded') { excludedCents += s.cents; continue; }
    const e = per.get(c.id) ?? { cents: 0, txns: new Set<number>() };
    e.cents += s.cents;
    e.txns.add(s.txnId);
    per.set(c.id, e);
  }

  const categories: MonthCat[] = [];
  for (const c of i.categories) {
    if (c.kind !== 'spending') continue;
    const e = per.get(c.id);
    const spentCents = e ? -e.cents : 0;
    const limitCents = limitFor(c.id, month);
    if (c.archived && !e && limitCents == null) continue;
    const carryCents = c.rolloverFrom == null ? 0 : rolloverCarry({ rolloverFrom: c.rolloverFrom, month, limitFor: m => limitFor(c.id, m), spentFor: m => spentIn(c.id, m) });
    const availableCents = limitCents == null ? null : limitCents + carryCents;
    const leftCents = availableCents == null ? null : availableCents - spentCents;
    const paceCents = isCurrent && limitCents != null ? Math.round(limitCents * dom / dim) : null;
    let status: MonthCat['status'] = 'none';
    if (limitCents != null && !isFuture) {
      if (leftCents! < 0) status = 'over';
      else if (isCurrent && spentCents > paceCents! + limitCents / 10) status = 'ahead';
      else status = 'ok';
    }
    categories.push({
      id: c.id, name: c.name, groupName: c.groupName, sort: c.sort, archived: c.archived, spentCents, txnCount: e?.txns.size ?? 0, limitCents,
      standingCents: lim.usual(c.id, month), overrideCents: lim.own(c.id, month),
      carryCents, availableCents, leftCents, paceCents, status, rollover: c.rolloverFrom != null,
    });
  }
  categories.sort((a, b) => RANK[a.status] - RANK[b.status] || b.spentCents - a.spentCents);

  const incomeCats = i.categories.filter(c => c.kind === 'income' && per.has(c.id)).map(c => ({ id: c.id, name: c.name, groupName: c.groupName, amountCents: per.get(c.id)!.cents }));
  const incomeTotal = sum(incomeCats.map(c => c.amountCents));
  const spendCents = sum(categories.map(c => c.spentCents)) + uncategorised.outCents;
  const last = prevMonth(month);
  const room = isCurrent ? sum(categories.filter(c => c.limitCents != null).map(c => Math.max(0, c.leftCents!))) : 0;
  return {
    month, today, isCurrent, isFuture, dayOfMonth: dom, daysInMonth: dim, categories,
    income: { totalCents: incomeTotal, categories: incomeCats },
    spendCents, uncategorised, excludedCents,
    autoSortedCount: inMonth.filter(s => s.source === 'auto').length,
    unsortedCount: uncategorised.outCount + uncategorised.inCount,
    leftCents: incomeTotal - spendCents,
    running: {
      now: runningSpend(i.slices, catById, month, dom),
      last: i.slices.length && isFullMonth(firstDate(i.slices), last) ? runningSpend(i.slices, catById, last, daysInMonth(last)) : null,
    },
    safePerDayCents: isCurrent ? Math.floor(room / (dim - dom + 1)) : null,
  };
}

export function suggestLimits(i: { slices: Slice[]; categories: CategoryRow[]; today: string }): { categoryId: number; medianCents: number; suggestedCents: number; monthsUsed: number }[] {
  if (!i.slices.length) return [];
  const first = firstDate(i.slices);
  const cur = monthOf(i.today);
  const prev3 = [prevMonth(prevMonth(prevMonth(cur))), prevMonth(prevMonth(cur)), prevMonth(cur)];
  // A part month would drag the median down.
  const months = prev3.filter(m => isFullMonth(first, m));
  if (months.length < 2) return [];
  const out: { categoryId: number; medianCents: number; suggestedCents: number; monthsUsed: number }[] = [];
  for (const c of i.categories) {
    if (c.kind !== 'spending' || c.archived) continue;
    const v = months.map(m => Math.max(0, -sum(i.slices.filter(s => s.categoryId === c.id && monthOf(s.date) === m).map(s => s.cents)))).sort((a, b) => a - b);
    const mid = v.length >> 1;
    const median = v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
    if (median > 0) out.push({ categoryId: c.id, medianCents: median, suggestedCents: Math.ceil(median / 500) * 500, monthsUsed: months.length });
  }
  return out;
}
