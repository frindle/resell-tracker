// Evidence-first linking of orders to BigSky commitments, pure and unit tested.
//
// BigSky tells us which package filled a commitment: a fulfillment carries the tracking number of the scan
// that filled it (lib/bigskyCommitments.ts attachScanTracking). When exactly one order carries that
// tracking number, the order was shipped for that commitment, for the fulfillment's quantity. Nothing about
// the item title is used. When it is not certain, nothing is linked and the order is reported so a person
// decides:
//   several  more than one order carries the tracking number, or the scan covers several boxes (so the
//            quantity cannot be tied to this one)
//   too-many linking it would take the commitment's links past its commitmentAmount
// An order that is locked, cancelled or already linked to anything (BFMR, BG or BigSky) is never touched,
// and a commitment the person unlinked on purpose (dismissed) is never linked again.
import { ordersForTracking, type BigSkyFulfillment } from './bigskyCommitments.ts';

export type TrackCommitment = {
  id: number;
  commitmentAmount: number;
  /** The person removed a link to it: automatic linking leaves it alone. */
  dismissed: boolean;
  fulfillments: readonly BigSkyFulfillment[];
  /** Units on every link it already has, whatever the order. */
  linkedQty: number;
};

export type TrackOrder = {
  id: number;
  trackingNumbers: string | null;
  /** Not cancelled, not locked and with no link of any kind. */
  eligible: boolean;
};

export type TrackLink = { orderId: number; commitmentId: number; quantity: number };
export type TrackUnplaced = { orderId: number; commitmentId: number; reason: 'several' | 'too-many' };

export function planTrackingLinks(
  commitments: readonly TrackCommitment[],
  orders: readonly TrackOrder[],
): { links: TrackLink[]; unplaced: TrackUnplaced[] } {
  const links: TrackLink[] = [];
  const unplaced: TrackUnplaced[] = [];
  const withTracking = orders.filter(o => (o.trackingNumbers ?? '').trim() !== '');
  // Units one order would take from one commitment, over all its fulfillments.
  const wanted = new Map<string, TrackLink>();
  const bad = new Set<string>();
  const unplace = (orderId: number, commitmentId: number, reason: TrackUnplaced['reason']) => {
    const k = `${orderId}:${commitmentId}`;
    if (!bad.has(k)) unplaced.push({ orderId, commitmentId, reason });
    bad.add(k);
  };
  for (const c of commitments) {
    if (c.dismissed) continue;
    for (const f of c.fulfillments) {
      if (!f.trackingNumbers?.length) continue;
      const hit = ordersForTracking(withTracking, f.trackingNumbers);
      if (hit.length === 0) continue;
      // An order that cannot be linked (locked, cancelled, linked already) is the person's: skip quietly.
      if (hit.length === 1 && !hit[0].eligible) continue;
      if (hit.length > 1 || f.trackingNumbers.length > 1) {
        for (const o of hit) if (o.eligible) unplace(o.id, c.id, 'several');
        continue;
      }
      if (!Number.isInteger(f.quantity) || f.quantity < 1) continue;
      const k = `${hit[0].id}:${c.id}`;
      const w = wanted.get(k);
      if (w) w.quantity += f.quantity; else wanted.set(k, { orderId: hit[0].id, commitmentId: c.id, quantity: f.quantity });
    }
  }
  // Within a commitment, take links in order while they fit. One that does not fit is reported, never clamped.
  const used = new Map(commitments.map(c => [c.id, c.linkedQty] as const));
  const cap = new Map(commitments.map(c => [c.id, c.commitmentAmount] as const));
  for (const w of wanted.values()) {
    if (bad.has(`${w.orderId}:${w.commitmentId}`)) continue;
    const u = used.get(w.commitmentId) ?? 0;
    if (u + w.quantity > (cap.get(w.commitmentId) ?? 0)) { unplace(w.orderId, w.commitmentId, 'too-many'); continue; }
    used.set(w.commitmentId, u + w.quantity);
    links.push(w);
  }
  // An order that two commitments both claim by tracking is one box filling two items only if both are
  // certain; they each are (each is its own scan), so both links stand.
  return { links, unplaced };
}
