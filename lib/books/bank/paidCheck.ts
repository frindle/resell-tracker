// Report-only: where a payout is recorded two ways that disagree (Order.bgPaidAmount vs the groups' per-order payment cents).
import type { MatchGroupPayment } from '../match.ts';
import { addDays } from '../../groupPaymentDay.ts';

/** Payments older than this many days are not compared (the BFMR batches only reach back 200 days). */
export const PAID_CHECK_DAYS = 199;

export type PaidMismatch = {
  orderId: number;
  /** The tracker's paid cents; null when the tracker does not count the order as paid. */
  trackerCents: number | null;
  groupCents: number;
  diffCents: number;
  payments: { group: string | null; paidDay: string; cents: number }[];
};

export function paidMismatches(
  payments: readonly MatchGroupPayment[],
  orders: readonly { orderId: number; paidCents: number }[],
  today: string,
): PaidMismatch[] {
  const since = addDays(today, -PAID_CHECK_DAYS);
  const tracker = new Map(orders.map(o => [o.orderId, o.paidCents]));
  const by = new Map<number, { sum: number; payments: PaidMismatch['payments'] }>();
  for (const p of payments) {
    if (p.paidDay < since) continue;
    for (const o of p.orders) {
      const e = by.get(o.orderId) ?? { sum: 0, payments: [] };
      e.sum += o.cents;
      e.payments.push({ group: p.group ?? null, paidDay: p.paidDay, cents: o.cents });
      by.set(o.orderId, e);
    }
  }
  const out: PaidMismatch[] = [];
  for (const [orderId, e] of by) {
    const t = tracker.get(orderId) ?? null;
    if (t !== null && t === e.sum) continue;
    out.push({
      orderId, trackerCents: t, groupCents: e.sum, diffCents: e.sum - (t ?? 0),
      payments: e.payments.sort((a, b) => a.paidDay.localeCompare(b.paidDay)),
    });
  }
  return out.sort((a, b) => Math.abs(b.diffCents) - Math.abs(a.diffCents) || a.orderId - b.orderId);
}
