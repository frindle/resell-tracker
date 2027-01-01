// A card's spending this year, for a cap like "2x on the first $50,000 a year". Banks count a purchase in the year it is
// charged, and stores charge when they ship, so an order placed in December and charged in January belongs to the new year.
import { laDay } from './books/dates.ts';

export function spendPeriodStart(card: { spendYearType: string; spendYearResetMMDD: string | null }, today: string): string {
  const year = Number(today.slice(0, 4));
  const [mm, dd] = card.spendYearType === 'cardmember' ? (card.spendYearResetMMDD ?? '').split('/').map(Number) : [];
  if (!mm || !dd) return `${year}-01-01`;
  const day = `-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  return `${year}${day}` > today ? `${year - 1}${day}` : `${year}${day}`;
}

export type SpendOrder = { orderDate: Date; shippedAt: Date | null; trackingNumbers: string | null; expectedDeliveryEnd: Date | null };

/**
 * The day an order counts on: its bank charge when one is linked, today while it has not shipped and is still due (it will
 * be charged later), else the day it was placed.
 * shortcut: an order charged in parts counts whole on its first charge, split it when one straddles a year end for real.
 */
export function spendDay(o: SpendOrder, chargedOn: string | undefined, today: string): string {
  if (chargedOn) return chargedOn;
  if (o.shippedAt) return laDay(o.shippedAt);
  return stillDue(o, today) ? today : laDay(o.orderDate);
}

/** Not shipped and still due: a store charges when it ships, so this one will be charged later. */
export const stillDue = (o: SpendOrder, today: string) =>
  !o.shippedAt && !o.trackingNumbers && !!o.expectedDeliveryEnd && o.expectedDeliveryEnd.toISOString().slice(0, 10) >= today;

/** The day the running total first passed the limit; null while the total is not over it. */
export function overSince(entries: readonly { day: string; cents: number }[], limitCents: number): string | null {
  let sum = 0, since: string | null = null;
  for (const e of [...entries].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))) {
    sum += e.cents;
    if (sum <= limitCents) since = null; else since ??= e.day;
  }
  return since;
}
