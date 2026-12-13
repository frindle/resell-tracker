// The ship-status chip of an order row / card. Pure; app/orders/page.tsx renders it.
//
//   not shipped, deadline        -> "Ships By <date>" (red when overdue or within 3 days)
//   not shipped, no deadline     -> "Pending shipment" (group orders only)
//   shipped, no tracking number  -> "Shipped, no tracking #" alert (group orders only)
//   tracking number present      -> nothing here; the delivery badges speak
//
// "Shipped" without a tracking number means a shipping or delivery email said so (Order.shippedAt, set only by such
// an email and never cleared) but no number has reached the order. An expected delivery date alone does not count:
// order-confirmation and delay emails carry one too ("Arriving Tuesday").
// Known gap: one tracking number on the order hides this alert even if a second shipment has none.

import { deadlineDaysLeft } from './deliveryDeadline.ts';

export type ShipChipInput = {
  /** Group order: the buyer is BuyingGroup, BigSky or BFMR. */
  group: boolean;
  /** The order, or a BFMR link of it, has a tracking number. */
  hasTracking: boolean;
  /** The group already has the item (BFMR received). */
  received: boolean;
  /** A shipping or delivery email said the merchant shipped (Order.shippedAt is set). */
  shippedSignal: boolean;
  /** A carrier or merchant delivery row says delivered. */
  delivered?: boolean;
  deliveryDeadline: string | Date | null | undefined;
  /** The order date. Older shippedAt-less rows are judged by age (see NO_TRACKING_ALERT_DAYS). */
  orderDate?: string | Date | null;
  /** The merchant's expected delivery day has passed with no delivery. */
  expectedLate?: boolean;
  now?: number;
};

/**
 * A group order with no tracking number older than this is red "No tracking" even when no email said shipped.
 * Main flagged every such order red at once; this keeps the alert for old rows (shippedAt is null on every row that
 * predates it) without nagging on a day-old order.
 */
export const NO_TRACKING_ALERT_DAYS = 3;

export type ShipChip =
  | { kind: 'ships_by'; label: string; tone: 'normal' | 'near' | 'overdue'; title: string }
  | { kind: 'pending_shipment'; label: string; tone: 'neutral'; title: string }
  | { kind: 'shipped_no_tracking'; label: string; tone: 'alert'; title: string }
  | { kind: 'no_tracking'; label: string; tone: 'overdue'; title: string };

const DAY_MS = 24 * 60 * 60 * 1000;

const shortDay = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function shipChip(i: ShipChipInput): ShipChip | null {
  if (i.hasTracking || i.received) return null;
  const dl = i.deliveryDeadline ? new Date(i.deliveryDeadline) : null;
  const dlOk = dl != null && Number.isFinite(dl.getTime());
  const now = i.now ?? Date.now();
  if (i.group && i.delivered) {
    return { kind: 'shipped_no_tracking', label: 'Delivered, no tracking #', tone: 'alert', title: 'This order was delivered but no tracking number has reached it; the group needs one' };
  }
  if (i.delivered) return null; // a delivered non-group order has nothing left to ship, so no Ships By / Overdue
  if (i.group && i.shippedSignal) {
    return { kind: 'shipped_no_tracking', label: 'Shipped, no tracking #', tone: 'alert', title: 'The merchant shipped this order but no tracking number has reached it' };
  }
  const od = i.orderDate ? new Date(i.orderDate) : null;
  const stale = i.group && (i.expectedLate === true || (od != null && Number.isFinite(od.getTime()) && now - od.getTime() >= NO_TRACKING_ALERT_DAYS * DAY_MS));
  if (dlOk) {
    const daysLeft = deadlineDaysLeft(dl, now)!; // calendar days in the group's zone: 0 = due today
    const overdue = daysLeft < 0;
    if (stale && !overdue && daysLeft > 3) {
      return { kind: 'no_tracking', label: 'No tracking', tone: 'overdue', title: `No tracking number yet. Group delivery deadline: ${shortDay(dl)}` };
    }
    return {
      kind: 'ships_by',
      label: `Ships By ${shortDay(dl)}${overdue ? ' · Overdue' : ''}`,
      tone: overdue ? 'overdue' : daysLeft <= 3 ? 'near' : 'normal',
      title: `Group delivery deadline: ${shortDay(dl)}`,
    };
  }
  if (stale) return { kind: 'no_tracking', label: 'No tracking', tone: 'overdue', title: 'No tracking number yet' };
  if (i.group) return { kind: 'pending_shipment', label: 'Pending shipment', tone: 'neutral', title: 'Not shipped yet' };
  return null;
}

// One status chain per order; the highest stage that applies wins.
export type OrderStage =
  | 'cancelled_delivered' // cancelled, but the carrier delivered it or the group has it: an alert, never hidden
  | 'cancelled'
  | 'processed'           // the group processed it (BFMR processed / paid, BG credited and no sale-price sync)
  | 'received'            // the group shows it received (BFMR received, BG fulfilled, BigSky scans)
  | 'delivered'           // a carrier delivery row says delivered (any source)
  | 'shipped'             // has a tracking number
  | 'shipped_no_tracking' // a shipping email said shipped, but no tracking number
  | 'pending_shipment';   // not shipped; the Ships By date rides on the chip when a deadline exists

export type StageInput = {
  cancelled: boolean;
  processed: boolean;
  received: boolean;
  delivered: boolean;
  notReceived: boolean; // the group checks receipt and does not have it
  hasTracking: boolean;
  shippedSignal: boolean;
};

export function orderStage(i: StageInput): OrderStage {
  // Carrier says delivered but the group never got it: lost and refunded, not an item you kept.
  if (i.cancelled) return i.received || i.processed || (i.delivered && !i.notReceived) ? 'cancelled_delivered' : 'cancelled';
  if (i.processed) return 'processed';
  if (i.received) return 'received';
  if (i.delivered) return 'delivered';
  if (i.hasTracking) return 'shipped';
  if (i.shippedSignal) return 'shipped_no_tracking';
  return 'pending_shipment';
}

export type ShipChipFacts = {
  group: boolean;
  hasTracking: boolean;
  stage: OrderStage;
  shippedAt: string | Date | null | undefined;
  deliveryDeadline: string | Date | null | undefined;
  orderDate: string | Date | null | undefined;
  expectedLate: boolean;
  now?: number;
};

/**
 * The chip for an order row, from facts the page derives. The real tracking flag is passed through (a delivered
 * order with no number must still say so); only a group-received or processed order shows no chip.
 */
export function shipChipFor(f: ShipChipFacts): ShipChip | null {
  if (f.stage === 'received' || f.stage === 'processed') return null;
  return shipChip({
    group: f.group,
    hasTracking: f.hasTracking,
    received: false,
    shippedSignal: !!f.shippedAt,
    delivered: f.stage === 'delivered',
    deliveryDeadline: f.deliveryDeadline,
    orderDate: f.orderDate,
    expectedLate: f.expectedLate,
    now: f.now,
  });
}
