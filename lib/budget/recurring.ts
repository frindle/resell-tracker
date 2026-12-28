// Recurring bills: derived from rows on every read; only the user's decisions are stored.
import { addDays } from '../books/dates.ts';
import { addMonthsClamped, diffDays } from './dates.ts';
import { isBroadKey } from './storeKey.ts';
import type { Bill, BillDecision, Cadence, CatKind, Series } from './types.ts';

type Row = { txnId: number; date: string; key: string; cents: number; categoryKind: CatKind | null };

const median = (a: number[]): number => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const spread = (a: number[]): number => (Math.max(...a) - Math.min(...a)) / median(a);

// Weekly, biweekly, monthly only: the feed is too short to see a quarterly or yearly pattern.
const CLASSES: { cadence: Cadence; lo: number; hi: number; tol: number }[] = [
  { cadence: 'weekly', lo: 6, hi: 8, tol: 1 }, { cadence: 'biweekly', lo: 13, hi: 16, tol: 2 }, { cadence: 'monthly', lo: 27, hi: 34, tol: 4 },
];

export function addCadence(day: string, c: Cadence, n = 1): string {
  if (c === 'weekly') return addDays(day, 7 * n);
  if (c === 'biweekly') return addDays(day, 14 * n);
  return addMonthsClamped(day, (c === 'monthly' ? 1 : c === 'quarterly' ? 3 : 12) * n);
}

function asSeries(rows: Row[], key: string, storeKey: string, dir: 'out' | 'in', today: string): Series | null {
  if (rows.length < 3) return null;
  const r = [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const gaps = r.slice(1).map((x, i) => diffDays(r[i].date, x.date));
  const g = median(gaps);
  const cls = CLASSES.find(c => g >= c.lo && g <= c.hi);
  if (!cls || gaps.filter(x => Math.abs(x - g) <= cls.tol).length < 0.8 * gaps.length) return null;
  const a = r.map(x => Math.abs(x.cents));
  if (median(a) === 0 || spread(a) > 0.5) return null;
  const n = a.length;
  const earlier = a.slice(0, -1);
  const sign = dir === 'out' ? -1 : 1;
  const medEarlier = median(earlier);
  const priceChange = n >= 4 && spread(earlier) <= 0.03 && Math.abs(a[n - 1] - medEarlier) > Math.max(100, 0.03 * medEarlier)
    ? { fromCents: sign * Math.round(medEarlier), toCents: sign * a[n - 1] } : null;
  const lastDate = r[n - 1].date;
  const nextDate = cls.cadence === 'monthly' ? addMonthsClamped(lastDate, 1) : addDays(lastDate, Math.round(g));
  const grace = Math.max(3, Math.round(0.1 * g));
  return {
    key, storeKey, dir, cadence: cls.cadence, variable: spread(a) > 0.15 && !priceChange, lastDate, nextDate, count: n, priceChange,
    amountCents: sign * (priceChange ? a[n - 1] : Math.round(median(a.slice(-3)))),
    state: diffDays(lastDate, today) > 2.5 * g ? 'stopped' : diffDays(nextDate, today) > grace ? 'missed' : 'active',
  };
}

export function detectRecurring(i: { rows: Row[]; today: string }): Series[] {
  const groups = new Map<string, Row[]>();
  for (const r of i.rows) {
    if (r.categoryKind === 'excluded' || r.cents === 0) continue;
    const k = `${r.key}|${r.cents < 0 ? 'out' : 'in'}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out: Series[] = [];
  for (const [k, rows] of groups) {
    const dir = k.endsWith('|out') ? 'out' : 'in';
    const key = k.slice(0, -dir.length - 1);
    const s = asSeries(rows, k, key, dir, i.today);
    if (s) { out.push(s); continue; }
    if (!isBroadKey(key)) continue;
    const byDollars = new Map<number, Row[]>();
    for (const r of rows) { const d = Math.round(Math.abs(r.cents) / 100); byDollars.set(d, [...(byDollars.get(d) ?? []), r]); }
    for (const [d, sub] of byDollars) { const t = asSeries(sub, `${key}|${d}|${dir}`, key, dir, i.today); if (t) out.push(t); }
  }
  return out.filter(s => s.state !== 'stopped');
}

/** A manual (or hand-dated) bill keeps rolling forward until its next date is no more than 3 days in the past. */
function roll(next: string, c: Cadence, today: string): string {
  let k = 0;
  while (addCadence(next, c, k) < addDays(today, -3)) k++;
  return addCadence(next, c, k);
}

/** A real calendar day in 2000..2100: addDays throws on '2026-99-99' and roll() loops from far-off years. */
export function realDay(d: string): boolean {
  const t = new Date(`${d}T12:00:00Z`);
  return !Number.isNaN(+t) && t.toISOString().slice(0, 10) === d && d >= '2000-01-01' && d <= '2100-12-31';
}

export function mergeBills(series: Series[], decisions: BillDecision[], today: string): { bills: Bill[]; dismissedCount: number } {
  const dec = new Map(decisions.map(d => [d.key, d]));
  const bills: Bill[] = [];
  let dismissedCount = 0;
  for (const s of series) {
    const d = dec.get(s.key);
    if (d?.status === 'dismissed') { dismissedCount++; continue; }
    const b: Bill = { ...s, status: 'suggested', label: s.storeKey, categoryId: null };
    if (d?.status === 'confirmed') {
      b.status = 'confirmed';
      b.label = d.label ?? b.label;
      b.categoryId = d.categoryId;
      b.cadence = d.cadence ?? b.cadence;
      if (d.amountCents != null) { b.amountCents = d.amountCents; b.dir = d.amountCents < 0 ? 'out' : 'in'; }
      if (d.nextDate && realDay(d.nextDate)) { b.nextDate = roll(d.nextDate, b.cadence, today); b.state = 'active'; }
    }
    bills.push(b);
  }
  for (const d of decisions) {
    if (d.status !== 'manual' || !d.nextDate || !realDay(d.nextDate) || !d.cadence || d.amountCents == null) continue;
    const nextDate = roll(d.nextDate, d.cadence, today);
    bills.push({
      key: d.key, storeKey: d.key, dir: d.amountCents < 0 ? 'out' : 'in', cadence: d.cadence, amountCents: d.amountCents, variable: false,
      lastDate: nextDate, nextDate, count: 0, priceChange: null, state: 'active', status: 'manual', label: d.label ?? 'Bill', categoryId: d.categoryId,
    });
  }
  return { bills, dismissedCount };
}

/** Dates in (from, to] this bill falls due. */
export function occurrences(b: Bill, from: string, to: string): string[] {
  if (b.state === 'missed') return [];
  const out: string[] = [];
  for (let k = 0; ; k++) {
    let d = addCadence(b.nextDate, b.cadence, k);
    if (d > to) break;
    if (d <= from) {
      if (k > 0) continue;
      d = addDays(from, 1); // still active, so it is due any day now
    }
    out.push(d);
  }
  return out;
}
