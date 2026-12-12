// What each buying group still owes, for the Analytics page. Uses paymentStatus (the Orders page badge logic) so the two
// always agree. Pure: the endpoint feeds it orders plus the carrier/group-receipt facts; nothing here touches the database.
import { paymentStatus, type OrderForPaymentStatus } from './paymentStatus.ts';
import { isFullyReturned } from './returnStatus.ts';

export type OwedOrder = OrderForPaymentStatus & {
  /** From the Orders page's delivery display; null when nothing is known. */
  delivery: { deliveredOk: boolean; receivedOk: boolean } | null;
  /** Set when the order is quarantined (Home leaves these out of Outstanding by Group, so this does too). */
  blockedAddressPattern?: string | null;
};

/** Count of orders, dollars still owed on the ones with an expected amount, and how many had no amount (counted, never summed as $0). */
export type OwedCell = { count: number; amount: number; noAmount: number };
export type OwedColumn = 'received' | 'delivered' | 'transit' | 'overdue' | 'partial';
export const OWED_COLUMNS: OwedColumn[] = ['received', 'delivered', 'transit', 'overdue', 'partial'];
export type OwedRow = Record<OwedColumn, OwedCell> & { group: string; total: OwedCell };
export type OwedByGroup = {
  rows: OwedRow[];
  totals: Omit<OwedRow, 'group'>;
  /** Finished short payments: not owed, listed on their own. `amount` is the dollars paid short. */
  short: { count: number; amount: number };
};

const cents = (n: number) => Math.round(n * 100) / 100;
const emptyCell = (): OwedCell => ({ count: 0, amount: 0, noAmount: 0 });
const emptyRow = (group: string): OwedRow => ({ group, received: emptyCell(), delivered: emptyCell(), transit: emptyCell(), overdue: emptyCell(), partial: emptyCell(), total: emptyCell() });

function add(cell: OwedCell, owed: number | null) {
  cell.count++;
  if (owed == null) cell.noAmount++; else cell.amount = cents(cell.amount + owed);
}

// A zero (or negative) amount is a missing one: commitmentSalePrice writes 0 when an order's last commitment link is removed.
const positive = (n: number | null | undefined) => (n != null && n > 0 ? n : null);

/** Dollars still owed on an order, or null when it has no expected amount. */
export function owedAmount(o: Pick<OrderForPaymentStatus, 'bgExpectedPayout' | 'salePrice' | 'bgPaidAmount' | 'bgClaimPaidAmount'>): number | null {
  const expected = positive(o.bgExpectedPayout) ?? positive(o.salePrice);
  if (expected == null) return null;
  if ((o.bgClaimPaidAmount ?? 0) > 0) return 0; // a claim settles the order (lib/paymentStatus.ts)
  return cents(Math.max(0, expected - (o.bgPaidAmount ?? 0) - (o.bgClaimPaidAmount ?? 0)));
}

export const NO_GROUP = 'No group';

// Intentional differences from Home's "Outstanding by Group" (the owed basis otherwise matches: sale price when the expected
// payout is not above zero, owed = basis - paid, included when > 0):
//  - basis is the expected payout when there is one (Home always uses the sale price);
//  - orders ignored by a rule are excluded;
//  - orders with no group are shown as "No group".
export function owedByGroup(orders: OwedOrder[]): OwedByGroup {
  const byGroup = new Map<string, OwedRow>();
  const short = { count: 0, amount: 0 };
  for (const o of orders) {
    // Settled orders owe nothing, as on Home: fully returned (even if partly paid) and quarantined ones.
    if (o.blockedAddressPattern) continue;
    if (isFullyReturned(o.returns, [...o.bfmrLinks.map(l => l.quantity), ...o.commitmentLinks.map(l => l.quantity)])) continue;
    let status = paymentStatus(o);
    // Home's basis is the sale price. paymentStatus reads an expected payout of 0 as "nothing expected, so paid"; when the
    // sale price shows a remainder after a partial payment (and it is not a finished short pay), it is still owed.
    if (status === 'paid' && !o.salePriceSynced && positive(o.bgExpectedPayout) == null && ((o.bgPaidAmount ?? 0) + (o.bgClaimPaidAmount ?? 0)) > 0
      && !((o.bgShortPaid ?? 0) > 0.01) && (owedAmount(o) ?? 0) > 0.01) status = 'partial';
    if (status === 'short') { short.count++; short.amount = cents(short.amount + (o.bgShortPaid ?? 0)); continue; }
    if (status !== 'pending' && status !== 'overdue' && status !== 'partial') continue;
    const col: OwedColumn = status === 'pending'
      ? (o.delivery?.receivedOk ? 'received' : o.delivery?.deliveredOk ? 'delivered' : 'transit')
      : status;
    const name = o.buyer?.name || NO_GROUP;
    const row = byGroup.get(name) ?? byGroup.set(name, emptyRow(name)).get(name)!;
    const owed = owedAmount(o);
    add(row[col], owed);
    add(row.total, owed);
  }
  const rows = [...byGroup.values()].sort((a, b) => b.total.amount - a.total.amount || b.total.count - a.total.count || a.group.localeCompare(b.group));
  const totals = emptyRow('');
  for (const r of rows) for (const k of [...OWED_COLUMNS, 'total'] as const) {
    totals[k].count += r[k].count; totals[k].noAmount += r[k].noAmount; totals[k].amount = cents(totals[k].amount + r[k].amount);
  }
  const { group: _g, ...t } = totals;
  return { rows, totals: t, short };
}
