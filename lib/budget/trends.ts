// Pure month-by-month totals and the biggest changes since the months before. No database.
import { monthOf } from '../books/dates.ts';
import { monthsBetween, prevMonth } from './dates.ts';
import type { CategoryRow, Slice } from './types.ts';

export type TrendsPayload = { months: string[]; monthsOfData: number; series: { categoryId: number; name: string; groupName: string; byMonth: number[] }[]; totalByMonth: number[]; incomeByMonth: number[]; changes: { categoryId: number; name: string; lastMonthCents: number; avgPriorCents: number; deltaCents: number; pct: number | null }[] };

export function trends(i: { slices: Slice[]; categories: CategoryRow[]; today: string; months?: number }): TrendsPayload {
  const cur = monthOf(i.today);
  const first = i.slices.reduce<string | null>((m, s) => (m == null || s.date < m ? s.date : m), null);
  let from = cur;
  for (let n = 1; n < (i.months ?? 12); n++) from = prevMonth(from);
  const months = first == null ? [] : monthsBetween(monthOf(first) > from ? monthOf(first) : from, cur);
  const at = new Map(months.map((m, k) => [m, k]));
  const kind = new Map(i.categories.map(c => [c.id, c.kind]));
  const spent = new Map<number, number[]>();
  const totalByMonth = months.map(() => 0);
  const incomeByMonth = months.map(() => 0);
  for (const s of i.slices) {
    const k = at.get(monthOf(s.date));
    if (k == null) continue;
    if (s.categoryId == null) { if (s.cents < 0) totalByMonth[k] -= s.cents; continue; }
    const kd = kind.get(s.categoryId);
    if (kd === 'income') incomeByMonth[k] += s.cents;
    else if (kd === 'spending') {
      const v = spent.get(s.categoryId) ?? months.map(() => 0);
      v[k] -= s.cents;
      spent.set(s.categoryId, v);
      totalByMonth[k] -= s.cents;
    }
  }
  const series = i.categories.filter(c => spent.has(c.id)).map(c => ({ categoryId: c.id, name: c.name, groupName: c.groupName, byMonth: spent.get(c.id)! }));

  const lastK = at.get(prevMonth(cur));
  const changes: TrendsPayload['changes'] = [];
  // Needs two completed months before this one: one to compare, one to compare against.
  if (lastK != null && lastK >= 1) {
    for (const s of series) {
      const prior = s.byMonth.slice(Math.max(0, lastK - 3), lastK);
      const avgPriorCents = Math.round(prior.reduce((a, b) => a + b, 0) / prior.length);
      const lastMonthCents = s.byMonth[lastK];
      const deltaCents = lastMonthCents - avgPriorCents;
      const pct = avgPriorCents === 0 ? null : Math.round(deltaCents / Math.abs(avgPriorCents) * 100);
      if (Math.abs(deltaCents) >= 2500 && (pct == null || Math.abs(pct) >= 20)) changes.push({ categoryId: s.categoryId, name: s.name, lastMonthCents, avgPriorCents, deltaCents, pct });
    }
    changes.sort((a, b) => Math.abs(b.deltaCents) - Math.abs(a.deltaCents));
  }
  return { months, monthsOfData: months.length, series, totalByMonth, incomeByMonth, changes: changes.slice(0, 5) };
}
