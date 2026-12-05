// The Bloom Ledger half of the Analytics page, kept apart from the reselling figures so the page never waits on the ledger
// (it answers in 10-30 s). /api/analytics carries the reselling figures; /api/analytics/bloom carries what is built here, and
// the page joins the two (mergeBloomMonthly). Pure: the reader is passed in, so tests can run without the ledger.
import { getRange, getPriorYearRange, type PeriodKey } from './analytics.ts';
import { bloomInRange, withBloomMonthly, type BloomPnl, type InvoiceMoney } from './bloomInvoice.ts';
import type { BloomStatus } from './bloomRead.ts';

export const ANALYTICS_PERIODS: PeriodKey[] = [
  'current_month', 'last_month', 'current_quarter', 'last_quarter', 'ytd', 'last_year',
];

/** One month of Bloom, dollars, in the shape withBloomMonthly gives. */
export type BloomMonth = { month: string; bloomGross: number; bloomCost: number; bloomNet: number; bloomToDate: boolean };
export type BloomPart = {
  periods: { period: PeriodKey; bloom: { current: BloomPnl; comparison: BloomPnl } }[];
  months: BloomMonth[];
  bloomInvoiceCount: number;
  bloomStatus: BloomStatus;
};

/** Everything Bloom adds to the page, from the invoices and how trustworthy the live month is. */
export function buildBloomPart(money: InvoiceMoney[], status: BloomStatus, now: Date): BloomPart {
  const periods = ANALYTICS_PERIODS.map(period => {
    const range = getRange(period, now), prior = getPriorYearRange(period, now);
    return { period, bloom: { current: bloomInRange(money, range.start, range.end), comparison: bloomInRange(money, prior.start, prior.end) } };
  });
  const months = withBloomMonthly([] as { month: string; profit: number }[], money, month => ({ month, profit: 0 }))
    .map(({ month, bloomGross, bloomCost, bloomNet, bloomToDate }) => ({ month, bloomGross, bloomCost, bloomNet, bloomToDate }));
  return { periods, months, bloomInvoiceCount: money.length, bloomStatus: status };
}

/** The reader's answer turned into a BloomPart (the route passes loadInvoiceMoneyWithStatus). */
export async function loadBloomPart(read: () => Promise<{ money: InvoiceMoney[]; status: BloomStatus }>, now: Date): Promise<BloomPart> {
  const { money, status } = await read();
  return buildBloomPart(money, status, now);
}

/** Join Bloom onto the reselling monthly rows: the same result as withBloomMonthly(resell, invoices, blank). */
export function mergeBloomMonthly<T extends { month: string; profit: number }>(resell: T[], bloom: BloomMonth[], blank: (month: string) => T): (T & BloomMonth & { combined: number })[] {
  const by = new Map(bloom.map(b => [b.month, b]));
  const rowOf = new Map(resell.map(r => [r.month, r]));
  const months = [...new Set([...rowOf.keys(), ...by.keys()])].sort();
  return months.map(month => {
    const row = rowOf.get(month) ?? blank(month);
    const b = by.get(month) ?? { month, bloomGross: 0, bloomCost: 0, bloomNet: 0, bloomToDate: false };
    return { ...row, ...b, combined: Math.round((row.profit + b.bloomNet) * 100) / 100 };
  });
}
