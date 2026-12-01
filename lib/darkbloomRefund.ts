// A refunded return on a Darkbloom purchase, as bloom-ledger should see it. Pure; the push is in lib/darkbloomPurchaseService.ts.
//   - A refund that lands in the tax year of the purchase takes the cost down: all of it voids the entry, part of it posts
//     the entry again at the net amount (the same void + post the service already uses for any change). bloom-ledger builds
//     each month's invoice live from the entries, so a past month simply reads lower.
//   - A refund that lands in a later tax year leaves the entry alone (that year's return already deducted it) and posts the
//     money as other income (kind "receipt"), dated the day it came back.
//   - Hardware never becomes income: a hardware cost entry is a depreciable asset (its basis), so a refund always takes the
//     basis down, whenever it comes. A fully returned Mac leaves no asset to depreciate.
import type { BloomCategory } from './darkbloomPurchase.ts';

export type RefundReturn = {
  id: number; status: string; refundAmount: number | null;
  refundedDay: string | null; // YYYY-MM-DD (Los Angeles) the refund posted
  createdDay: string;         // fallback when the refund day was never recorded
};

export type RefundIncome = { returnId: number; cents: number; day: string };
export type RefundSplit = { netCents: number; incomes: RefundIncome[] };

const cents = (d: number) => Math.round(d * 100);
const year = (day: string) => day.slice(0, 4);

/** Split an order's refunded returns into what reduces the cost and what is income. `chargeCents` caps the reduction.
 * `category` is the entry's bloom-ledger category: a hardware refund always reduces the cost. */
export function splitRefunds(orderDay: string, chargeCents: number, returns: readonly RefundReturn[], category?: BloomCategory): RefundSplit {
  let net = 0;
  const incomes: RefundIncome[] = [];
  for (const r of [...returns].sort((a, b) => a.id - b.id)) {
    if (r.status !== 'refunded' || r.refundAmount == null || !(r.refundAmount > 0)) continue;
    const c = cents(r.refundAmount);
    const day = r.refundedDay ?? r.createdDay;
    if (category !== 'hardware' && year(day) > year(orderDay)) incomes.push({ returnId: r.id, cents: c, day });
    else net += c;
  }
  return { netCents: Math.min(net, Math.max(0, chargeCents)), incomes };
}

export type IncomeEntry = {
  kind: 'receipt'; date: string; amount_cents: number; category: BloomCategory; vendor: string; note: string; purpose: string;
  business_pct: 100; ref: string;
};

export const incomeRef = (i: RefundIncome) => `resell:refund:${i.returnId}:${i.cents}`;

/** The body of POST /v1/accounting/entries for a refund that came in a later tax year. The ref makes a repeat a no-op. */
export function buildIncome(
  o: { id: number; platform: string; orderNumber: string | null; darkbloomCategory: string | null }, i: RefundIncome, category: BloomCategory,
): IncomeEntry {
  return {
    kind: 'receipt', date: i.day, amount_cents: i.cents, category, vendor: o.platform.slice(0, 120),
    note: `Refund for ${o.orderNumber ? `order ${o.orderNumber}` : `order #${o.id}`}`.slice(0, 1000),
    purpose: 'Refund of a Darkbloom purchase from an earlier tax year', business_pct: 100, ref: incomeRef(i),
  };
}
