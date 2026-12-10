// Pure rules for "is this reservation really held by BFMR, and what may we do with it".
// No DB, no I/O. Used by the sync, the reserve flow, the submit gate and the linker UI.
//
// The tracker used to show a reservation as reserved whenever a local row said so:
// the reserve POST's 2xx was trusted, rows BFMR stopped returning stayed "reserved"
// forever, a linked order showed as linked with no order number on BFMR's side, and
// a reservation cancelled on BFMR still rendered a (disabled) Submit button.

/** Local status for a row BFMR no longer returns although we never saw it purchased. */
export const NOT_RESERVED_STATUS = 'not_reserved';

const DEAD = new Set(['cancelled', 'canceled', 'closed', 'returned', 'return']);

/** Cancelled / closed / returned on BFMR: nothing more can be done with the row. */
export function isDeadReservationStatus(status: string | null | undefined): boolean {
  return DEAD.has(String(status ?? '').trim().toLowerCase());
}

/** Why tracking must not be submitted for a reservation in this status; null when it may. */
export function reservationSubmitBlock(status: string | null | undefined): string | null {
  const s = String(status ?? '').trim().toLowerCase();
  if (s === NOT_RESERVED_STATUS) return 'BFMR does not hold this reservation (not reserved) — reserve it again on BFMR first';
  if (isDeadReservationStatus(s)) return `Cancelled on BFMR (${s}) — there is nothing to submit tracking to`;
  return null;
}

export interface GhostCandidate {
  id: number;
  lineKey: string | null;
  status: string;
  purchaseId: string | null;
  shipmentId: string | null;
}

/**
 * Local 'reserved' rows (no purchase, no shipment) that a FULL open pull no longer
 * returned: BFMR dropped them (expired, cancelled, never created). An empty pull
 * proves nothing (outage / empty page), so it flags nothing.
 */
export function ghostReservedRowIds(rows: readonly GhostCandidate[], seenLineKeys: ReadonlySet<string>): number[] {
  if (seenLineKeys.size === 0) return [];
  return rows
    .filter(r =>
      r.status === 'reserved' && r.purchaseId === null && r.shipmentId === null &&
      r.lineKey !== null && !seenLineKeys.has(r.lineKey))
    .map(r => r.id);
}

export type OrderNumberPushState = 'sent' | 'not_sent' | 'no_order_number' | 'dead';

const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');

/** Does BFMR's row carry the order number of the order it is linked to? */
export function orderNumberPushState(
  orderNumber: string | null | undefined,
  reservation: { status: string | null | undefined; bfmrOrderId: string | null | undefined },
): OrderNumberPushState {
  if (isDeadReservationStatus(reservation.status)) return 'dead';
  const o = digits(orderNumber);
  if (o === '') return 'no_order_number';
  const r = digits(reservation.bfmrOrderId);
  if (r === '') return 'not_sent';
  const shorter = o.length <= r.length ? o : r;
  const agree = shorter.length >= 7 && (o.includes(r) || r.includes(o));
  return agree ? 'sent' : 'not_sent';
}

export interface ItemCapacity { max_can_reserve?: number; remaining_reservations?: number }

/**
 * BFMR answers the reserve POST with a 2xx even when it created nothing. Count the
 * reservation as made only when the item's capacity (what this account can still
 * reserve, or what is left) dropped by at least the quantity asked for.
 */
export function reservationConfirmed(before: ItemCapacity, after: ItemCapacity | null, qty: number): boolean {
  if (!after) return false;
  const dropped = (a: number | undefined, b: number | undefined) =>
    typeof a === 'number' && typeof b === 'number' && a - b >= qty;
  return dropped(before.max_can_reserve, after.max_can_reserve) || dropped(before.remaining_reservations, after.remaining_reservations);
}
