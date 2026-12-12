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

/** BG pays each receipt's total plus a 5 cent tracking reward per package; the tracker's paid amount leaves the reward out. */
export const BG_REWARD_CENTS = 5;
/** At most this much reward on one order (10 packages) is taken as reward, not a mismatch. */
const BG_REWARD_MAX_CENTS = 50;

/** A BFMR batch rebuilt from two paid days together (`bfmr:D1+D2`): a guess for deposit matching that repeats the single days. */
const isBfmrTwoDay = (p: MatchGroupPayment) => p.group === 'bfmr' && /^bfmr:\d{4}-\d{2}-\d{2}\+/.test(p.ref ?? '');

/**
 * Orders whose paid amount in the tracker differs from what the groups' payments name for them. Compared: payments paid in the
 * last PAID_CHECK_DAYS days up to today (a payment dated later is scheduled, not paid), never BFMR's two-day guesses. An under-paid order is not reported when a total-only payment of the same group, dated on/after its last attributed payment and at least the gap, could cover it. A BG-only
 * order paid more than the tracker by a multiple of the 5 cent tracking reward (up to 50 cents) is not reported.
 */
export function paidMismatches(
  payments: readonly MatchGroupPayment[],
  orders: readonly { orderId: number; paidCents: number }[],
  today: string,
): PaidMismatch[] {
  const since = addDays(today, -PAID_CHECK_DAYS);
  const tracker = new Map(orders.map(o => [o.orderId, o.paidCents]));
  const by = new Map<number, { sum: number; payments: PaidMismatch['payments'] }>();
  for (const p of payments) {
    if (p.paidDay < since || p.paidDay > today || isBfmrTwoDay(p)) continue;
    for (const o of p.orders) {
      const e = by.get(o.orderId) ?? { sum: 0, payments: [] };
      e.sum += o.cents;
      e.payments.push({ group: p.group ?? null, paidDay: p.paidDay, cents: o.cents });
      by.set(o.orderId, e);
    }
  }
  const out: PaidMismatch[] = [];
  // A total-only payment excuses orders only until its amount is used up.
  const left = new Map(payments.filter(p => p.orders.length === 0).map(p => [p, p.amountCents]));
  for (const [orderId, e] of [...by].sort((a, b) => a[0] - b[0])) {
    const t = tracker.get(orderId) ?? null;
    if (t !== null && t === e.sum) continue;
    const reward = t !== null ? e.sum - t : 0;
    // A same-group payment stored as a total only, paid on/after the order's last attributed payment and big enough for the gap, may be the one that paid it.
    const gap = t !== null ? t - e.sum : 0;
    const last = [...e.payments].sort((a, b) => b.paidDay.localeCompare(a.paidDay))[0];
    const cover = gap > 0 ? [...left].find(([p, rest]) => (p.group ?? null) === last.group && p.paidDay >= last.paidDay && p.paidDay <= today && rest >= gap) : undefined;
    if (cover) { left.set(cover[0], cover[1] - gap); continue; }
    if (reward > 0 && reward <= BG_REWARD_MAX_CENTS && reward % BG_REWARD_CENTS === 0 && e.payments.every(x => x.group === 'bg')) continue;
    out.push({
      orderId, trackerCents: t, groupCents: e.sum, diffCents: e.sum - (t ?? 0),
      payments: e.payments.sort((a, b) => a.paidDay.localeCompare(b.paidDay)),
    });
  }
  return out.sort((a, b) => Math.abs(b.diffCents) - Math.abs(a.diffCents) || a.orderId - b.orderId);
}
