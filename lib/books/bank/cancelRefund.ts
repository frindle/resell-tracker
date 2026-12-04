// Cancelled orders that were charged and have no refund linked yet. Pure: no database.
import { dayDiff, type MatchCancelled } from '../match.ts';

/** A cancelled order's charge this many days old with no refund linked is listed. */
export const CANCEL_REFUND_WAIT_DAYS = 10;

export type CancelledNoRefund = { orderId: number; chargedCents: number; lastChargeDate: string; daysSince: number; darkbloom: boolean };

/** The link kind a refund of this cancelled order's charge takes. */
export const cancelRefundKind = (darkbloom: boolean) => (darkbloom ? 'darkbloom_cost_refund' : 'order_cancel_refund');

export function findCancelledNoRefund(cancelled: MatchCancelled[], today: string): CancelledNoRefund[] {
  const out: CancelledNoRefund[] = [];
  for (const o of cancelled) {
    if (o.charges.length === 0 || o.refundedCents > 0) continue;
    const last = o.charges.map(c => c.postedDate).sort().at(-1)!;
    const daysSince = dayDiff(last, today);
    if (daysSince < CANCEL_REFUND_WAIT_DAYS) continue;
    out.push({ orderId: o.orderId, chargedCents: o.charges.reduce((x, c) => x + c.cents, 0), lastChargeDate: last, daysSince, darkbloom: o.darkbloom });
  }
  return out.sort((a, b) => a.lastChargeDate.localeCompare(b.lastChargeDate) || a.orderId - b.orderId);
}
