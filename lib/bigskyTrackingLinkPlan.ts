// Evidence-first linking of orders to BigSky commitments, pure and unit tested.
//
// BigSky tells us which package filled a commitment: a fulfillment carries the tracking number of the scan
// that filled it (lib/bigskyCommitments.ts attachScanTracking). When exactly one order carries that
// tracking number, the order was shipped for that commitment, for the fulfillment's quantity. Nothing about
// the item title is used. When it is not certain, nothing is linked and the order is reported so a person
// decides:
//   tracking-several  more than one order carries the tracking number, or the scan covers several boxes (so the
//            quantity cannot be tied to this one)
//   tracking-too-many linking it would take the commitment's links past its commitmentAmount
// An order that is locked, cancelled or linked to a BFMR or BG commitment is never touched. An order that
// already has BigSky links is touched only for the commitments its own tracking matches: a link there is
// raised to the units all its scanned boxes add up to (never lowered, and only a link this linker made: a link
// a person set or lowered is theirs), another match gets its own link, and a commitment the person unlinked on purpose (dismissed) is never linked again.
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
  /** Not cancelled, not locked and with no BFMR or BG link. */
  eligible: boolean;
  /** Its BigSky links so far. */
  bigSky?: readonly { commitmentId: number; quantity: number; /** Made by this linker (a link a person set is never raised). */ auto?: boolean }[];
};

/** `quantity` is the order's total units on the commitment; `existing` what its link holds now (0 = no link yet). */
export type TrackLink = { orderId: number; commitmentId: number; quantity: number; existing: number };
export type TrackUnplaced = { orderId: number; commitmentId: number; reason: 'tracking-several' | 'tracking-too-many' };

export function planTrackingLinks(
  commitments: readonly TrackCommitment[],
  orders: readonly TrackOrder[],
): { links: TrackLink[]; unplaced: TrackUnplaced[]; matched: ReadonlyMap<number, ReadonlySet<number>> } {
  const links: TrackLink[] = [];
  const unplaced: TrackUnplaced[] = [];
  const orderById = new Map(orders.map(o => [o.id, o] as const));
  const withTracking = orders.filter(o => (o.trackingNumbers ?? '').trim() !== '');
  // Units one order would take from one commitment, over all its fulfillments.
  const wanted = new Map<string, TrackLink>();
  const bad = new Set<string>();
  const unplace = (orderId: number, commitmentId: number, reason: TrackUnplaced['reason']) => {
    const k = `${orderId}:${commitmentId}`;
    if (!bad.has(k)) unplaced.push({ orderId, commitmentId, reason });
    bad.add(k);
  };
  // Commitments each order's tracking matches: its existing BigSky links must all be among them.
  const matched = new Map<number, Set<number>>();
  for (const c of commitments) for (const f of c.fulfillments) {
    if (!f.trackingNumbers?.length) continue;
    for (const o of ordersForTracking(withTracking, f.trackingNumbers, true)) {
      if (!matched.has(o.id)) matched.set(o.id, new Set());
      matched.get(o.id)!.add(c.id);
    }
  }
  const open = (o: TrackOrder) => o.eligible && (o.bigSky ?? []).every(l => matched.get(o.id)?.has(l.commitmentId));
  for (const c of commitments) {
    if (c.dismissed) continue;
    for (const f of c.fulfillments) {
      if (!f.trackingNumbers?.length) continue;
      const hit = ordersForTracking(withTracking, f.trackingNumbers, true);
      if (hit.length === 0) continue;
      // An order that cannot be linked (locked, cancelled, linked elsewhere) is the person's: skip quietly.
      if (hit.length === 1 && !open(hit[0])) continue;
      if (hit.length > 1 || f.trackingNumbers.length > 1) {
        for (const o of hit) if (open(o)) unplace(o.id, c.id, 'tracking-several');
        continue;
      }
      if (!Number.isInteger(f.quantity) || f.quantity < 1) continue;
      const k = `${hit[0].id}:${c.id}`;
      const w = wanted.get(k);
      if (w) w.quantity += f.quantity; else wanted.set(k, { orderId: hit[0].id, commitmentId: c.id, quantity: f.quantity, existing: hit[0].bigSky?.find(l => l.commitmentId === c.id)?.quantity ?? 0 });
    }
  }
  // Within a commitment, take links in order while they fit. One that does not fit is reported, never clamped.
  const used = new Map(commitments.map(c => [c.id, c.linkedQty] as const));
  const cap = new Map(commitments.map(c => [c.id, c.commitmentAmount] as const));
  for (const w of wanted.values()) {
    if (bad.has(`${w.orderId}:${w.commitmentId}`)) continue;
    // A link a person set (or lowered) is theirs: only a link this linker made is ever raised.
    const mine = orderById.get(w.orderId)?.bigSky?.find(l => l.commitmentId === w.commitmentId);
    if (mine && !mine.auto) continue;
    // A link that already holds all the units is done (a re-run adds nothing); a smaller one is raised.
    const more = w.quantity - w.existing;
    if (more <= 0) continue;
    const u = used.get(w.commitmentId) ?? 0;
    if (u + more > (cap.get(w.commitmentId) ?? 0)) { unplace(w.orderId, w.commitmentId, 'tracking-too-many'); continue; }
    used.set(w.commitmentId, u + more);
    links.push(w);
  }
  // An order that two commitments both claim by tracking is one box filling two items only if both are
  // certain; they each are (each is its own scan), so both links stand. The run applies every link.
  return { links, unplaced, matched };
}
