// What to say about the budget, and when. Pure: alertsRun.ts loads, sends and remembers.
// The text goes through Pushover, an outside service, so it carries counts and fixed words only [R2].
import { inSendHours } from '../moneyAlertPlan.ts';
import { la, shiftDay } from '../laDay.ts';
import type { AlertMessage, BudgetPrefs, Slice } from './types.ts';

export type AlertInput = {
  now: Date; prefs: BudgetPrefs; month: string;
  over: { categoryId: number; spentCents: number; availableCents: number }[];       // current month, spending categories with a limit
  unusual: { txnId: number; amountCents: number; medianCents: number }[];           // already filtered, see unusualCharges
  priceRises: { key: string; toCents: number }[];
  billShort: { key: string; dueDate: string }[];
  told: Record<string, string>; sentOn: string | null; armed: boolean;
};

const TOLD_DAYS = 70;

export function pruneTold(told: Record<string, string>, today: string): Record<string, string> {
  const cutoff = shiftDay(today, -TOLD_DAYS);
  return Object.fromEntries(Object.entries(told).filter(([, day]) => day >= cutoff));
}

const many = (n: number, one: string, other: (n: number) => string) => (n === 1 ? one : other(n));

export function planBudgetAlerts(i: AlertInput): { message: AlertMessage | null; seed: string[] } {
  const a = i.prefs.alerts;
  const over = a.over ? i.over.filter(c => c.spentCents > c.availableCents).map(c => `over:${c.categoryId}:${i.month}`) : [];
  const near = a.near ? i.over.filter(c => c.availableCents > 0 && c.spentCents <= c.availableCents && c.spentCents * 10 >= c.availableCents * 9).map(c => `near:${c.categoryId}:${i.month}`) : [];
  const price = a.priceRise ? i.priceRises.map(p => `price:${p.key}:${p.toCents}`) : [];
  const short = a.billShort ? i.billShort.map(b => `short:${b.key}:${b.dueDate}`) : [];
  const unusual = a.unusual ? i.unusual.map(u => `unusual:${u.txnId}`) : [];

  if (!i.armed) return { message: null, seed: [...over, ...near, ...price, ...short, ...unusual] };
  if (!inSendHours(i.now) || i.sentOn === la(i.now).day) return { message: null, seed: [] };

  const fresh = (keys: string[]) => [...new Set(keys)].filter(k => !(k in i.told));
  const [o, n, p, s, u] = [over, near, price, short, unusual].map(fresh);
  const lines = [
    o.length && many(o.length, '1 category is over its limit', c => `${c} categories are over their limit`),
    n.length && many(n.length, '1 category is close to its limit', c => `${c} categories are close to their limit`),
    p.length && 'A subscription price went up, see Bills',
    s.length && 'A bill is due soon with low cash, see Outlook',
    u.length && many(u.length, '1 unusually large charge', c => `${c} unusually large charges`),
  ].filter((l): l is string => typeof l === 'string');
  if (!lines.length) return { message: null, seed: [] };
  return { message: { title: 'Budget', text: lines.join('\n'), keys: [...o, ...n, ...p, ...s, ...u] }, seed: [] };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : Math.floor((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
};

/** Outflow slices of the last 3 days (spending or uncategorised) that are 3x the median of at least 5 earlier ones from the same store and 100 dollars or more. */
export function unusualCharges(slices: Slice[], spendingIds: ReadonlySet<number>, today: string): { txnId: number; amountCents: number; medianCents: number }[] {
  const out = slices.filter(s => s.cents < 0 && (s.categoryId == null || spendingIds.has(s.categoryId)));
  const from = shiftDay(today, -3);
  const result: { txnId: number; amountCents: number; medianCents: number }[] = [];
  for (const s of out) {
    if (s.date < from || s.date > today || -s.cents < 10000) continue;
    const earlier = out.filter(e => e.key === s.key && e.date < s.date).map(e => -e.cents);
    if (earlier.length < 5) continue;
    const med = median(earlier);
    if (-s.cents >= 3 * med) result.push({ txnId: s.txnId, amountCents: -s.cents, medianCents: med });
  }
  return result;
}
