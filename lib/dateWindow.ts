export type DateWindow = 'month' | '3m' | '6m' | 'ytd' | '1y' | 'all';

export const DATE_WINDOWS: { value: DateWindow; label: string }[] = [
  { value: 'month', label: 'Current month' },
  { value: '3m', label: 'Last 3 months' },
  { value: '6m', label: 'Last 6 months' },
  { value: 'ytd', label: 'Year to date' },
  { value: '1y', label: 'Last year' },
  { value: 'all', label: 'All time' },
];

/** Local midnight `months` calendar months before `now`, with the day clamped (Aug 31 minus 6 months is Feb 28, not Mar 3). */
function monthsBack(now: Date, months: number): Date {
  const first = new Date(now.getFullYear(), now.getMonth() - months, 1 + 0);
  const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return new Date(first.getFullYear(), first.getMonth(), Math.min(now.getDate() + 0, lastDay));
}

export function windowStartDate(w: DateWindow, now: Date = new Date()): Date | null {
  if (w === 'all') return null;
  if (w === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
  if (w === '3m') return monthsBack(now, 3);
  if (w === '6m') return monthsBack(now, 6);
  if (w === 'ytd') return new Date(`${now.getFullYear()}-01-01`);
  return monthsBack(now, 12);
}

export function windowStartIso(w: DateWindow): string | undefined {
  const d = windowStartDate(w);
  return d ? d.toISOString().slice(0, 10) : undefined;
}
