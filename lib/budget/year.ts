// One calendar year, month by month: real money for the past, then limits, bills and usual spending for what is ahead.
import { monthOf } from '../books/dates.ts';
import { addMonthsClamped } from './dates.ts';
import { suggestLimits } from './month.ts';
import { amountOn, occurrences } from './recurring.ts';
import type { Bill, CategoryRow, LimitRow, Slice } from './types.ts';

/** `billCents` is what is still due from Bills. Limits are only given for months that can still change. */
export type YearCell = { cents: number; billCents: number; limitCents: number | null; overrideCents: number | null };
export type YearRow = { categoryId: number | null; groupName: string; name: string; cells: (YearCell | null)[]; totalCents: number };
export type YearPayload = {
  year: number; months: string[]; currentMonth: string; firstYear: number;
  rows: YearRow[]; incomeByMonth: (number | null)[]; spendByMonth: (number | null)[];
  /** Where the income ahead comes from: confirmed pay in Bills, else the usual month, else nothing known yet. */
  incomeFrom: 'bills' | 'usual' | null;
};

// Stand-in ids, so uncategorised spending and income go through the same "usual month" maths as a category.
const NONE = 0, INCOME = -1;

export function yearPlan(i: { slices: Slice[]; categories: CategoryRow[]; limits: LimitRow[]; bills: Bill[]; year: number; today: string }): YearPayload {
  const { year, today } = i;
  const cur = monthOf(today);
  const months = Array.from({ length: 12 }, (_, n) => addMonthsClamped(`${year}-01-01`, n).slice(0, 7));
  const kind = new Map(i.categories.map(c => [c.id, c.kind]));
  const first = i.slices.reduce((m, s) => (s.date < m ? s.date : m), today);
  const limitOf = new Map(i.limits.map(l => [`${l.categoryId}|${l.month}`, l.limitCents]));

  // Positive = spent (or, for INCOME, received). Uncategorised money in is not income, as on the month page.
  const slices = i.slices.map(s => {
    if (s.categoryId == null) return s.cents < 0 ? { ...s, categoryId: NONE } : s;
    return kind.get(s.categoryId) === 'income' ? { ...s, categoryId: INCOME, cents: -s.cents } : s;
  });
  const real = new Map<string, number>();
  for (const s of slices) if (s.categoryId != null) real.set(`${s.categoryId}|${monthOf(s.date)}`, (real.get(`${s.categoryId}|${monthOf(s.date)}`) ?? 0) - s.cents);

  const stand = (id: number, name: string): CategoryRow => ({ id, groupName: '', name, kind: 'spending', sort: 1e9, rolloverFrom: null, archived: false, aliases: [] });
  const spending = [...i.categories.filter(c => c.kind === 'spending').sort((a, b) => a.sort - b.sort), stand(NONE, 'No category yet')];
  const usual = new Map(suggestLimits({ slices, categories: [...spending, stand(INCOME, 'Income')], today }).map(u => [u.categoryId, u.medianCents]));

  // The same bills the cash forecast counts. A bill without a category goes where its own charges went last.
  const lastCat = new Map<string, { date: string; id: number }>();
  for (const s of i.slices) {
    const k = `${s.key}|${s.cents < 0 ? 'out' : 'in'}`;
    if (s.categoryId != null && s.date >= (lastCat.get(k)?.date ?? '')) lastCat.set(k, { date: s.date, id: s.categoryId });
  }
  const often = new Map<string, number>(), rare = new Map<string, number>();
  let payKnown = false;
  for (const b of i.bills) {
    if (b.status === 'suggested' && (b.amountCents > 0 || b.state !== 'active')) continue;
    const cat = b.categoryId ?? lastCat.get(`${b.storeKey}|${b.dir}`)?.id ?? NONE;
    if (kind.get(cat) === 'excluded') continue;
    const pay = b.amountCents > 0;
    if (pay) payKnown = true;
    const id = pay ? INCOME : kind.get(cat) === 'spending' ? cat : NONE;
    const to = b.cadence === 'yearly' || b.cadence === 'quarterly' ? rare : often;
    for (const d of occurrences(b, today, `${year}-12-31`)) to.set(`${id}|${monthOf(d)}`, (to.get(`${id}|${monthOf(d)}`) ?? 0) + Math.abs(amountOn(b, d)));
  }

  const cell = (c: CategoryRow, m: string): YearCell | null => {
    const k = `${c.id}|${m}`;
    const spent = real.get(k) ?? 0, billCents = (often.get(k) ?? 0) + (rare.get(k) ?? 0);
    if (m < cur) return m < monthOf(first) ? null : { cents: spent, billCents: 0, limitCents: null, overrideCents: null };
    const overrideCents = limitOf.get(k) ?? null;
    const limitCents = c.archived ? null : overrideCents ?? limitOf.get(`${c.id}|`) ?? null;
    // Rollover saves up for a big bill, so its month costs the limit and not the whole bill again.
    const saved = limitCents != null && c.rolloverFrom != null && c.rolloverFrom <= m;
    const soFar = m === cur ? spent : 0;
    const cents = saved ? Math.max(soFar, limitCents)
      : limitCents != null ? Math.max(soFar + billCents, limitCents)
        : m === cur ? Math.max(soFar + billCents, usual.get(c.id) ?? 0)
          : Math.max(often.get(k) ?? 0, usual.get(c.id) ?? 0) + (rare.get(k) ?? 0);
    return { cents, billCents, limitCents, overrideCents };
  };

  const rows = spending
    .map(c => { const cells = months.map(m => cell(c, m)); return { c, cells, totalCents: cells.reduce((s, x) => s + (x?.cents ?? 0), 0) }; })
    .filter(r => (!r.c.archived && r.c.id !== NONE) || r.cells.some(x => x?.cents))
    .map(({ c, cells, totalCents }): YearRow => ({ categoryId: c.id || null, groupName: c.groupName, name: c.name, cells, totalCents }));

  const income = (m: string): number | null => {
    const got = real.get(`${INCOME}|${m}`) ?? 0;
    if (m < cur) return m < monthOf(first) ? null : got;
    const soFar = m === cur ? got : 0;
    return payKnown ? soFar + (often.get(`${INCOME}|${m}`) ?? 0) + (rare.get(`${INCOME}|${m}`) ?? 0) : Math.max(soFar, usual.get(INCOME) ?? 0);
  };
  return {
    year, months, currentMonth: cur, firstYear: Number(first.slice(0, 4)), rows,
    incomeByMonth: months.map(income),
    spendByMonth: months.map((m, n) => (m < monthOf(first) ? null : rows.reduce((s, r) => s + (r.cells[n]?.cents ?? 0), 0))),
    incomeFrom: payKnown ? 'bills' : usual.has(INCOME) ? 'usual' : null,
  };
}
