// The ship-status chip of an order row / card. Pure; app/orders/page.tsx renders it.
//
//   not shipped, deadline        -> "Ships By <date>" (red when overdue or within 3 days)
//   not shipped, no deadline     -> "Pending shipment" (group orders only)
//   shipped, no tracking number  -> "Shipped, no tracking #" alert (group orders only)
//   tracking number present      -> nothing here; the delivery badges speak
//
// "Shipped" without a tracking number means a shipping email or the carrier / retailer gave a delivery estimate
// (Order.expectedDeliverySource email | carrier) but no number has reached the order.

export type ShipChipInput = {
  /** Group order: the buyer is BuyingGroup, BigSky or BFMR. */
  group: boolean;
  /** The order, or a BFMR link of it, has a tracking number. */
  hasTracking: boolean;
  /** The group already has the item (BFMR received). */
  received: boolean;
  /** A shipping email or carrier / retailer shipped signal exists. */
  shippedSignal: boolean;
  deliveryDeadline: string | Date | null | undefined;
  now?: number;
};

export type ShipChip =
  | { kind: 'ships_by'; label: string; tone: 'normal' | 'near' | 'overdue'; title: string }
  | { kind: 'pending_shipment'; label: string; tone: 'neutral'; title: string }
  | { kind: 'shipped_no_tracking'; label: string; tone: 'alert'; title: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/** expectedDeliverySource values that mean the merchant says it shipped. */
export function isShippedSource(source: string | null | undefined): boolean {
  return source === 'email' || source === 'carrier';
}

const shortDay = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function shipChip(i: ShipChipInput): ShipChip | null {
  if (i.hasTracking || i.received) return null;
  const dl = i.deliveryDeadline ? new Date(i.deliveryDeadline) : null;
  const dlOk = dl != null && Number.isFinite(dl.getTime());
  if (i.group && i.shippedSignal) {
    return { kind: 'shipped_no_tracking', label: 'Shipped, no tracking #', tone: 'alert', title: 'The merchant shipped this order but no tracking number has reached it' };
  }
  if (dlOk) {
    const daysLeft = Math.ceil((dl.getTime() - (i.now ?? Date.now())) / DAY_MS);
    const overdue = daysLeft < 0;
    return {
      kind: 'ships_by',
      label: `Ships By ${shortDay(dl)}${overdue ? ' · Overdue' : ''}`,
      tone: overdue ? 'overdue' : daysLeft <= 3 ? 'near' : 'normal',
      title: `Group delivery deadline: ${shortDay(dl)}`,
    };
  }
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
  | 'shipped_no_tracking' // shipped signal (shipping email / carrier estimate) but no tracking number
  | 'pending_shipment';   // not shipped; the Ships By date rides on the chip when a deadline exists

export type StageInput = {
  cancelled: boolean;
  processed: boolean;
  received: boolean;
  delivered: boolean;
  hasTracking: boolean;
  shippedSignal: boolean;
};

export function orderStage(i: StageInput): OrderStage {
  if (i.cancelled) return i.delivered || i.received || i.processed ? 'cancelled_delivered' : 'cancelled';
  if (i.processed) return 'processed';
  if (i.received) return 'received';
  if (i.delivered) return 'delivered';
  if (i.hasTracking) return 'shipped';
  if (i.shippedSignal) return 'shipped_no_tracking';
  return 'pending_shipment';
}
