// Day-by-day cash line from confirmed bills, with an optional average for everything else.
import { addDays } from '../books/dates.ts';
import { diffDays } from './dates.ts';
import { amountOn, occurrences } from './recurring.ts';
import type { Bill, CatKind, ForecastDay } from './types.ts';

const CARD_PAYMENT = /payment|pymt|autopay/;

/** The business part of what a card owes. A payment covers the oldest charges first, so the newest ones are what is still owed. */
export function businessOwed(owedCents: number, newestFirst: { cents: number; business: boolean }[]): number {
  let left = owedCents, out = 0;
  for (const c of newestFirst) {
    if (left <= 0) break;
    const open = Math.min(left, c.cents);
    left -= open;
    if (c.business) out += open;
  }
  return out;
}

export function buildForecast(i: { today: string; days: 30 | 60; startCents: number; cardsOwedCents: number; includeCards: boolean; bills: Bill[]; dailyVariableCents: number; includeVariable: boolean }): { days: ForecastDay[]; lowest: { date: string; cents: number }; firstBelowZero: string | null; billsDue: { date: string; key: string; label: string; amountCents: number }[] } {
  const end = addDays(i.today, i.days);
  // A suggested inflow is never counted: pay has to be confirmed first.
  // With cards taken on day 1, a suggested card payment would count the same money twice.
  const cardPay = (b: Bill) => i.includeCards && i.cardsOwedCents > 0 && b.status === 'suggested' && CARD_PAYMENT.test(b.storeKey);
  const counted = i.bills.filter(b => (b.status !== 'suggested' || (b.amountCents < 0 && b.state === 'active')) && !cardPay(b));
  const billsDue = counted
    .flatMap(b => occurrences(b, i.today, end).map(date => ({ date, key: b.key, label: b.label, amountCents: amountOn(b, date) })))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const variableCents = i.includeVariable ? i.dailyVariableCents : 0;
  let balance = i.startCents - (i.includeCards ? i.cardsOwedCents : 0);
  const days: ForecastDay[] = [];
  for (let n = 1; n <= i.days; n++) {
    const date = addDays(i.today, n);
    const due = billsDue.filter(b => b.date === date);
    const inCents = due.filter(b => b.amountCents > 0).reduce((s, b) => s + b.amountCents, 0);
    const outCents = -due.filter(b => b.amountCents < 0).reduce((s, b) => s + b.amountCents, 0);
    balance += inCents - outCents - variableCents;
    days.push({ date, balanceCents: balance, inCents, outCents, variableCents });
  }
  const low = days.reduce((m, d) => (d.balanceCents < m.balanceCents ? d : m), days[0]);
  return { days, lowest: { date: low.date, cents: low.balanceCents }, firstBelowZero: days.find(d => d.balanceCents < 0)?.date ?? null, billsDue };
}

export function dailyVariable(i: { rows: { date: string; key: string; cents: number; categoryKind: CatKind | null }[]; billKeys: Set<string>; manualOutDollars: Set<number>; today: string }): { dailyCents: number; note: string | null } {
  const from = addDays(i.today, -89);
  const rows = i.rows.filter(r => r.date >= from && r.date <= i.today);
  const span = rows.length ? diffDays(rows.reduce((m, r) => (r.date < m ? r.date : m), rows[0].date), i.today) + 1 : 0;
  if (span < 28) return { dailyCents: 0, note: 'Not enough history for day-to-day spending yet' };
  // shortcut: matches on whole dollars only, so an unrelated charge of the same dollar amount is left out too; upgrade if that shows up
  const total = rows
    .filter(r => r.cents < 0 && !i.manualOutDollars.has(Math.round(-r.cents / 100)) && (r.categoryKind === 'spending' || r.categoryKind == null) && !i.billKeys.has(`${r.key}|out`) && !i.billKeys.has(`${r.key}|${Math.round(-r.cents / 100)}|out`))
    .reduce((s, r) => s - r.cents, 0);
  return { dailyCents: Math.round(total / Math.min(90, span)), note: null };
}
