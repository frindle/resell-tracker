// Pure date helpers on 'YYYY-MM-DD' / 'YYYY-MM' strings (UTC math, no local time).
import { lastDayOfMonth, nextMonth } from '../books/dates.ts';

export function prevMonth(m: string): string {
  const y = Number(m.slice(0, 4));
  const mo = Number(m.slice(5, 7));
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
}

export const daysInMonth = (m: string): number => Number(lastDayOfMonth(m).slice(8, 10));

export const dayOfMonth = (day: string): number => Number(day.slice(8, 10));

/** Days from a to b (b - a). */
export const diffDays = (a: string, b: string): number => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);

/** Same day-of-month n months later (n may be negative), clamped to the month's last day. */
export function addMonthsClamped(day: string, n: number): string {
  const idx = Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1 + n;
  const m = `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
  return `${m}-${String(Math.min(dayOfMonth(day), daysInMonth(m))).padStart(2, '0')}`;
}

/** Every month from `from` to `to`, both included; empty when from > to. */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to; m = nextMonth(m)) out.push(m);
  return out;
}
