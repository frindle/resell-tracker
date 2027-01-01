// The stretch of days the Transactions tab lists.
import { addDays, lastDayOfMonth } from '../books/dates.ts';
import { addMonthsClamped, prevMonth } from './dates.ts';

export const PERIODS = [
  ['30d', 'Last 30 days'], ['month', 'This month'], ['last-month', 'Last month'], ['quarter', 'This quarter'],
  ['last-quarter', 'Last quarter'], ['year', 'This year'], ['last-year', 'Last year'], ['all', 'All charges'],
] as const;
export type Period = (typeof PERIODS)[number][0] | (string & {}); // or one month, 'YYYY-MM'

export function periodDays(p: Period, today: string): { from: string; to: string } {
  const m = today.slice(0, 7), year = Number(today.slice(0, 4));
  const months = (first: string, n: number) => ({ from: `${first}-01`, to: lastDayOfMonth(addMonthsClamped(`${first}-01`, n - 1).slice(0, 7)) });
  const quarter = `${year}-${String(Math.floor((Number(m.slice(5)) - 1) / 3) * 3 + 1).padStart(2, '0')}`;
  switch (p) {
    case '30d': return { from: addDays(today, -29), to: today };
    case 'month': return months(m, 1);
    case 'last-month': return months(prevMonth(m), 1);
    case 'quarter': return months(quarter, 3);
    case 'last-quarter': return months(addMonthsClamped(`${quarter}-01`, -3).slice(0, 7), 3);
    case 'year': return months(`${year}-01`, 12);
    case 'last-year': return months(`${year - 1}-01`, 12);
    case 'all': return { from: '2000-01-01', to: '2099-12-31' };
    default: return months(p, 1);
  }
}
