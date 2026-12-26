// Sales tax paid on orders sold to buying groups, by store, ship-to state and month. Pure. Facts only: whether any of it can be
// deducted, claimed or avoided is for the accountant.
import { toCsv } from '../csv.ts';
import { decimalCents } from '../money.ts';

const STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA PR RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));

/** Two-letter state of a US address as the stores write it ("City, DE 19720", "City, US-NH, 03051-4905", "Hudson NH 03051", one or many lines). */
export function shipState(address: string | null | undefined): string | null {
  if (!address) return null;
  const a = address.replace(/\s+/g, ' ').toUpperCase();
  // The last state followed by a zip code; street names ("IN", "OR", "LA") are only believed when a zip follows.
  const zipped = [...a.matchAll(/(?:^|[\s,])(?:US-)?([A-Z]{2})[\s,.]+\d{5}(?:-\d{4})?(?!\d)/g)].map(m => m[1]).filter(s => STATES.has(s));
  if (zipped.length) return zipped[zipped.length - 1];
  const m = /,\s*(?:US-)?([A-Z]{2})\s*(?:,?\s*(?:US|USA|UNITED STATES)\.?)?$/.exec(a.trim());
  return m && STATES.has(m[1]) ? m[1] : null;
}

export type TaxOrder = {
  id: number; store: string; day: string; address: string | null; taxAmount: number | null; subtotalAmount: number | null; cost: number;
  hasGroup: boolean; sold: boolean; paidByPerson: boolean; cancelled: boolean; giftCards: boolean; returned: boolean;
  /** Ignored by an address rule, blocked, a Darkbloom purchase, or linked as a personal charge. */
  personal: boolean; darkbloom: boolean;
};

export type TaxGroup = { key: string; orders: number; taxCents: number; unknown: number };
export type SalesTaxReport = {
  year: number; orders: number; taxCents: number; knownOrders: number; zeroOrders: number;
  unknownOrders: number; unknownCostCents: number; unknownGiftCardOrders: number;
  returnedWithTax: number;
  byStore: TaxGroup[]; byState: TaxGroup[]; byMonth: TaxGroup[];
  rows: { store: string; state: string; month: string; orders: number; taxCents: number; unknown: number }[];
  unknownIds: number[];
  leftOut: { personal: number; darkbloom: number; cancelled: number; noGroup: number; notSold: number; paidByPerson: number };
};

export const NO_STATE = 'unknown';

export function salesTaxReport(all: readonly TaxOrder[], year: number): SalesTaxReport {
  const leftOut = { personal: 0, darkbloom: 0, cancelled: 0, noGroup: 0, notSold: 0, paidByPerson: 0 };
  const rows = new Map<string, SalesTaxReport['rows'][number]>();
  const r: SalesTaxReport = { year, orders: 0, taxCents: 0, knownOrders: 0, zeroOrders: 0, unknownOrders: 0, unknownCostCents: 0, unknownGiftCardOrders: 0, returnedWithTax: 0, byStore: [], byState: [], byMonth: [], rows: [], unknownIds: [], leftOut };
  for (const o of all) {
    if (!o.day.startsWith(`${year}-`)) continue;
    const out = o.darkbloom ? 'darkbloom' : o.personal ? 'personal' : o.cancelled ? 'cancelled' : !o.hasGroup ? 'noGroup' : o.paidByPerson ? 'paidByPerson' : !o.sold ? 'notSold' : null;
    if (out) { leftOut[out]++; continue; }
    const known = o.taxAmount != null && Number.isFinite(o.taxAmount);
    const tax = known ? Math.round(o.taxAmount! * 100) : 0;
    const state = shipState(o.address) ?? NO_STATE, month = o.day.slice(0, 7);
    const k = `${o.store}|${state}|${month}`;
    const row = rows.get(k) ?? rows.set(k, { store: o.store, state, month, orders: 0, taxCents: 0, unknown: 0 }).get(k)!;
    row.orders++; row.taxCents += tax; r.orders++; r.taxCents += tax;
    if (known) { r.knownOrders++; if (tax === 0) r.zeroOrders++; if (tax !== 0 && o.returned) r.returnedWithTax++; }
    else { row.unknown++; r.unknownOrders++; r.unknownIds.push(o.id); r.unknownCostCents += Math.round(o.cost * 100); if (o.giftCards) r.unknownGiftCardOrders++; }
  }
  r.rows = [...rows.values()].sort((a, b) => a.store.localeCompare(b.store) || a.state.localeCompare(b.state) || a.month.localeCompare(b.month));
  const group = (f: (x: SalesTaxReport['rows'][number]) => string): TaxGroup[] => {
    const m = new Map<string, TaxGroup>();
    for (const x of r.rows) { const g = m.get(f(x)) ?? m.set(f(x), { key: f(x), orders: 0, taxCents: 0, unknown: 0 }).get(f(x))!; g.orders += x.orders; g.taxCents += x.taxCents; g.unknown += x.unknown; }
    return [...m.values()];
  };
  r.byStore = group(x => x.store).sort((a, b) => b.taxCents - a.taxCents || a.key.localeCompare(b.key));
  r.byState = group(x => x.state).sort((a, b) => b.taxCents - a.taxCents || a.key.localeCompare(b.key));
  r.byMonth = group(x => x.month).sort((a, b) => a.key.localeCompare(b.key));
  return r;
}

export function salesTaxCsv(r: SalesTaxReport): string {
  return toCsv(['Store', 'Ship-to state', 'Month', 'Orders', 'Sales tax paid', 'Orders with tax unknown'], [
    ...r.rows.map(x => [x.store, x.state, x.month, x.orders, decimalCents(x.taxCents), x.unknown]),
    ['TOTAL', '', '', r.orders, decimalCents(r.taxCents), r.unknownOrders],
  ]);
}
