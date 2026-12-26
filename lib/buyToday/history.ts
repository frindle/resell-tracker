// How long each group takes to pay this person and how often it pays short, from their own orders. Pure, unit tested.
import type { GroupId } from '../crossGroup.ts';
import { buyerGroups } from '../commitmentMatch.ts';

/** Fewer orders than this and the answer is "unknown". */
export const MIN_ORDERS = 5;
const DAY_MS = 86_400_000;

const OF: Record<string, GroupId> = { BFMR: 'bfmr', BG: 'bg', BigSky: 'bigsky' };
/** The group a buyer name stands for; null for a person or any other buyer. */
export function groupOfBuyer(name: string | null | undefined): GroupId | null {
  const g = buyerGroups(name);
  return g && g.length === 1 ? OF[g[0]] ?? null : null;
}

export type PaidOrder = {
  group: GroupId;
  orderedAt: Date;
  /** The day the group paid; null = not paid, or the group gives no date. */
  paidAt: Date | null;
  /** Dollars paid under what was agreed, on a finished order; null = the app does not work this out for the group. */
  short: number | null;
};
export type GroupHistory = {
  /** Days from order to payment, or null when there are too few orders to say. */
  pay: { median: number; slow: number; orders: number } | null;
  short: { rate: number; orders: number } | null;
};

const at = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];

export function groupHistory(orders: readonly PaidOrder[], group: GroupId): GroupHistory {
  const mine = orders.filter(o => o.group === group && o.paidAt);
  const days = mine.map(o => Math.round((o.paidAt!.getTime() - o.orderedAt.getTime()) / DAY_MS)).filter(d => d >= 0).sort((a, b) => a - b);
  const known = mine.filter(o => o.short != null);
  return {
    pay: days.length >= MIN_ORDERS ? { median: at(days, 0.5), slow: at(days, 0.9), orders: days.length } : null,
    short: known.length >= MIN_ORDERS ? { rate: known.filter(o => o.short! > 0.01).length / known.length, orders: known.length } : null,
  };
}

/** The usual sales tax share this person pays at a store on orders for a group; null when fewer than 3 orders show it. */
export function usualTax(orders: readonly { store: string; subtotal: number | null; tax: number | null }[], store: string): number | null {
  const r = orders.filter(o => o.store === store && o.subtotal != null && o.subtotal > 0 && o.tax != null && o.tax >= 0).map(o => o.tax! / o.subtotal!).sort((a, b) => a - b);
  return r.length >= 3 ? at(r, 0.5) : null;
}
