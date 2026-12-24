import { fulfillmentsForOrder, sameTracking, type BigSkyFulfillment } from './bigskyCommitments.ts';
import { LATE_RECEIPT_DAYS, PENDING_SHIPMENT_DAYS } from './deliveryVsReceived.ts';
import { pacificDay } from './expectedDelivery.ts';

const DAY_MS = 86_400_000;

export type ShortCountOrder = {
  trackingNumbers: string | null;
  expectedDeliveryEnd: Date | null;
  /** autoLinked: made from a scan, so it copies the scanned units and plans none of its own. */
  bigSkyLinks: readonly { quantity: number; autoLinked: boolean; commitment: { itemUpc: string } }[];
  /** Refunded returns: units the store already paid back. */
  returns: readonly { quantity: number }[];
};

/**
 * Units set aside by hand for BigSky that its scans did not count, per item: BigSky may fill one item over several
 * commitments, and another item's scan says nothing about this one. The first scan marks the whole order credited, which
 * silences every other "not received" rule, so a 1-of-2 count shows up only here. Null while nothing was scanned,
 * while the store still expects to deliver, or while another box of the order may be on its way or in line to be scanned.
 */
export function bigskyShortCount(
  order: ShortCountOrder,
  commitments: readonly { itemUpc: string; fulfillments: readonly BigSkyFulfillment[] }[],
  carrier: readonly { trackingNumber: string; deliveredAt: Date | null }[],
  now: Date,
): { units: number; since: Date | null } | null {
  const hits = fulfillmentsForOrder(commitments, order.trackingNumbers);
  const scans = hits.map(h => h.fulfillment);
  if (!scans.length) return null;
  const missing = new Map<string, number>();
  for (const l of order.bigSkyLinks) if (!l.autoLinked) missing.set(l.commitment.itemUpc, (missing.get(l.commitment.itemUpc) ?? 0) + l.quantity);
  for (const h of hits) if (missing.has(h.commitment.itemUpc)) missing.set(h.commitment.itemUpc, missing.get(h.commitment.itemUpc)! - h.fulfillment.quantity);
  const units = [...missing.values()].reduce((s, n) => s + Math.max(0, n), 0) - order.returns.reduce((s, r) => s + r.quantity, 0);
  if (units <= 0) return null;
  if (order.expectedDeliveryEnd && order.expectedDeliveryEnd.getTime() >= pacificDay(now)!.getTime()) return null;

  const times = scans.map(f => Date.parse(f.date)).filter(Number.isFinite);
  const since = times.length ? new Date(Math.max(...times)) : null;
  const under = (d: Date | null, days: number) => d != null && now.getTime() - d.getTime() < days * DAY_MS;
  const unscanned = (order.trackingNumbers ?? '').split(',').map(s => s.trim()).filter(Boolean)
    .filter(t => !scans.some(f => (f.trackingNumbers ?? []).some(n => sameTracking(t, n))));
  const coming = unscanned.some(t => {
    const delivered = carrier.find(c => sameTracking(c.trackingNumber, t))?.deliveredAt ?? null;
    return delivered ? under(delivered, LATE_RECEIPT_DAYS) : under(since, PENDING_SHIPMENT_DAYS);
  });
  return coming ? null : { units, since };
}
