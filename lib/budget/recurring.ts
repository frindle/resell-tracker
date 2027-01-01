// Recurring bills: derived from rows on every read; only the user's decisions are stored.
import { addDays, dayBefore, lastDayOfMonth, monthOf } from '../books/dates.ts';
import { addMonthsClamped, diffDays } from './dates.ts';
import { isBroadKey } from './storeKey.ts';
import type { Bill, BillDecision, Cadence, CatKind, Series } from './types.ts';

type Row = { txnId: number; date: string; key: string; cents: number; categoryKind: CatKind | null };

/** A split charge is several slices of one bank transaction: one row per transaction, so its parts do not look like a repeat on one date. `excluded` only when every part is. */
export function oneRowPerTxn(rows: Row[]): Row[] {
  const by = new Map<number, Row>();
  for (const r of rows) {
    const have = by.get(r.txnId);
    if (!have) { by.set(r.txnId, { ...r }); continue; }
    have.cents += r.cents;
    if (have.categoryKind === 'excluded') have.categoryKind = r.categoryKind;
  }
  return [...by.values()];
}

const median = (a: number[]): number => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const spread = (a: number[]): number => (Math.max(...a) - Math.min(...a)) / median(a);

// Weekly, biweekly, semimonthly (found separately in asSeries), monthly only: the feed is too short to see a quarterly or yearly pattern.
const CLASSES: { cadence: Cadence; lo: number; hi: number; tol: number }[] = [
  { cadence: 'weekly', lo: 6, hi: 8, tol: 1 }, { cadence: 'biweekly', lo: 13, hi: 16, tol: 2 }, { cadence: 'monthly', lo: 27, hi: 34, tol: 4 },
];

export function addCadence(day: string, c: Cadence, n = 1): string {
  if (c === 'weekly') return addDays(day, 7 * n);
  if (c === 'biweekly') return addDays(day, 14 * n);
  if (c === 'semimonthly') {
    // Pay that lands early or late around a weekend snaps back to the 1st or 15th; other pairs (5th and 20th) step half a month.
    for (let k = 0; k < n; k++) {
      const d = +day.slice(8);
      const next = (dd: number) => `${addMonthsClamped(day, 1).slice(0, 8)}${String(dd).padStart(2, '0')}`;
      day = d <= 3 ? `${day.slice(0, 8)}15` : d <= 11 ? addDays(day, 15) : d <= 17 ? next(1) : next(d >= 28 ? 15 : d - 15);
    }
    return day;
  }
  return addMonthsClamped(day, (c === 'monthly' ? 1 : c === 'quarterly' ? 3 : 12) * n);
}

function asSeries(rows: Row[], key: string, storeKey: string, dir: 'out' | 'in', today: string): Series | null {
  if (rows.length < 3) return null;
  const r = [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const gaps = r.slice(1).map((x, i) => diffDays(r[i].date, x.date));
  const g = median(gaps);
  // Pay on the 1st and 15th has gaps of 14 to 17 days: not 14-day pay when under 80% of the gaps are within a day of 14.
  const semi = g >= 13 && g <= 17 && gaps.filter(x => Math.abs(x - 14) <= 1).length < 0.8 * gaps.length && gaps.every(x => x >= 12 && x <= 18);
  const cls = semi ? { cadence: 'semimonthly' as Cadence, tol: 6 } : CLASSES.find(c => g >= c.lo && g <= c.hi);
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
  const nextDate = cls.cadence === 'monthly' || semi ? addCadence(lastDate, cls.cadence) : addDays(lastDate, Math.round(g));
  const grace = Math.max(3, Math.round(0.1 * g));
  return {
    key, storeKey, dir, cadence: cls.cadence, variable: spread(a) > 0.15 && !priceChange, lastDate, nextDate, count: n, priceChange,
    amountCents: sign * (priceChange ? a[n - 1] : Math.round(median(a.slice(-3)))),
    state: diffDays(lastDate, today) > 2.5 * g ? 'stopped' : diffDays(nextDate, today) > grace ? 'missed' : 'active',
  };
}

/** The key one charge's bill is saved under: the same one detectRecurring gives its series once it has repeated enough. */
export function billKey(key: string, cents: number): string {
  return `${key}${isBroadKey(key) ? `|${Math.round(Math.abs(cents) / 100)}` : ''}|${cents < 0 ? 'out' : 'in'}`;
}

type Charge = { date: string; cents: number };
/** The charges behind each possible bill, oldest first. */
export function chargesByBill(rows: Row[]): Map<string, Charge[]> {
  const by = new Map<string, Charge[]>();
  for (const r of rows) {
    if (r.categoryKind === 'excluded' || r.cents === 0) continue;
    const k = billKey(r.key, r.cents);
    by.set(k, [...(by.get(k) ?? []), { date: r.date, cents: r.cents }]);
  }
  for (const c of by.values()) c.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return by;
}

/**
 * Power, water and gas change with the season, so each month is expected to cost what it cost a year earlier. Without a
 * charge from then, the amount typed for that month; without that either, the usual amount.
 * shortcut: last year's amount as it was, with no allowance for a rate rise; upgrade when a second year of charges shows one.
 */
function byMonth(b: Bill, charges: Charge[], typed: (number | null)[] | null | undefined, pinned: boolean): number[] | undefined {
  const step = { monthly: 1, quarterly: 3, yearly: 12 }[b.cadence as string];
  if (!step) return undefined;
  const out = Array.from({ length: 12 }, () => b.amountCents);
  let known = false;
  for (let k = 0; k < 12 / step; k++) {
    const day = addCadence(b.nextDate, b.cadence, k), m = +day.slice(5, 7) - 1, before = addMonthsClamped(day, -12);
    const near = pinned || !b.variable ? [] : charges.filter(c => Math.abs(diffDays(c.date, before)) <= 20).sort((x, y) => Math.abs(diffDays(x.date, before)) - Math.abs(diffDays(y.date, before)));
    const cents = near[0]?.cents ?? (typed?.[m] ? (b.dir === 'out' ? -1 : 1) * typed[m]! : null);
    if (cents != null) { out[m] = cents; known = true; }
  }
  return known ? out : undefined;
}

/** What a bill is expected to cost on one day. */
export const amountOn = (b: Bill, day: string): number => b.months?.[+day.slice(5, 7) - 1] ?? b.amountCents;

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

export function mergeBills(series: Series[], decisions: BillDecision[], today: string, charges = new Map<string, Charge[]>()): { bills: Bill[]; dismissedCount: number } {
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
  const detected = new Set(series.map(s => s.key));
  for (const d of decisions) {
    if (d.status === 'dismissed' || detected.has(d.key) || !d.nextDate || !realDay(d.nextDate) || !d.cadence) continue;
    // Marked on a charge but not detected (yet): it stays until two dates have gone by without a charge.
    const own = d.status === 'confirmed' ? charges.get(d.key) ?? [] : [], last = own.at(-1);
    if (d.status === 'confirmed' && (!last || addCadence(last.date, d.cadence, 2) < today)) continue;
    const cents = d.amountCents ?? (last && Math.round(median(own.slice(-3).map(c => c.cents))));
    if (cents == null) continue;
    let nextDate = roll(d.nextDate, d.cadence, today);
    // Charged a little before its date: that one is paid, so the next is a full step later.
    const after = addCadence(nextDate, d.cadence);
    if (last && diffDays(last.date, nextDate) < diffDays(nextDate, after) / 2) nextDate = after;
    bills.push({
      key: d.key, storeKey: d.key, dir: cents < 0 ? 'out' : 'in', cadence: d.cadence, amountCents: cents, variable: own.length > 1 && spread(own.map(c => Math.abs(c.cents))) > 0.15,
      lastDate: last?.date ?? nextDate, nextDate, count: own.length, priceChange: null, state: 'active', status: d.status, label: d.label ?? 'Bill', categoryId: d.categoryId,
    });
  }
  for (const b of bills) {
    const d = b.status === 'suggested' ? undefined : dec.get(b.key), own = charges.get(b.key) ?? [];
    if (own.length) b.paidCents = own.at(-1)!.cents;
    if (d?.months) b.typedMonths = d.months;
    b.months = byMonth(b, own, d?.months, d?.amountCents != null);
    b.amountCents = amountOn(b, b.nextDate);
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

/** What the bills calendar shows for one month: each date still to come, and the last time a detected bill was charged. */
export function billsByDay(bills: Bill[], month: string, today: string): Map<string, { bill: Bill; paid: boolean }[]> {
  const out = new Map<string, { bill: Bill; paid: boolean }[]>();
  const put = (day: string, bill: Bill, paid: boolean) => { if (monthOf(day) === month) out.set(day, [...(out.get(day) ?? []), { bill: { ...bill, amountCents: paid ? bill.paidCents ?? bill.amountCents : amountOn(bill, day) }, paid }]); };
  for (const b of bills) {
    if (b.count > 0) put(b.lastDate, b, true); // count 0 = added by hand, so nothing was charged yet
    for (const d of occurrences(b, dayBefore(today), lastDayOfMonth(month))) put(d, b, false);
  }
  return out;
}
