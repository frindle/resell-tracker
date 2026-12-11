// Pure rules for "is this reservation really held by BFMR, and what may we do with it".
// No DB, no I/O. Used by the sync, the reserve flow, the submit gate and the linker UI.
//
// The tracker used to show a reservation as reserved whenever a local row said so:
// the reserve POST's 2xx was trusted, rows BFMR stopped returning stayed "reserved"
// forever, a linked order showed as linked with no order number on BFMR's side, and
// a reservation cancelled on BFMR still rendered a (disabled) Submit button.

/** Local status for a row BFMR no longer returns although we never saw it purchased. */
export const NOT_RESERVED_STATUS = 'not_reserved';

import { BFMR_TERMINAL_STATUSES } from './bfmr.ts';

const norm = (status: string | null | undefined) => String(status ?? '').trim().toLowerCase();

/** Cancelled / closed / returned / set aside on BFMR (or not reserved): nothing more can be done with the row. */
export function isDeadReservationStatus(status: string | null | undefined): boolean {
  const s = norm(status);
  return s === 'canceled' || s === NOT_RESERVED_STATUS || BFMR_TERMINAL_STATUSES.has(s);
}

const DEAD_LABEL: Record<string, string> = {
  cancelled: 'Cancelled on BFMR',
  canceled: 'Cancelled on BFMR',
  closed: 'Closed on BFMR',
  returned: 'Returned on BFMR',
  return: 'Returned on BFMR',
  set_aside: 'Set aside on BFMR',
  [NOT_RESERVED_STATUS]: 'Not reserved on BFMR',
};

/** Human label for a dead status; null when the status is not dead. */
export function deadReservationLabel(status: string | null | undefined): string | null {
  return isDeadReservationStatus(status) ? (DEAD_LABEL[norm(status)] ?? 'Cancelled on BFMR') : null;
}

/** Why tracking must not be submitted for a reservation in this status; null when it may. */
export function reservationSubmitBlock(status: string | null | undefined): string | null {
  const s = norm(status);
  if (s === NOT_RESERVED_STATUS) return 'BFMR does not hold this reservation (not reserved) — reserve it again on BFMR first';
  const label = deadReservationLabel(s);
  if (label) return `${label} (${s}) — there is nothing to submit tracking to`;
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

export interface GhostRow extends GhostCandidate { reserveId: string | null }

const TERMINAL_REPORTED = new Set(['cancelled', 'canceled', 'set_aside']);

/**
 * reserve_id of each entry of BFMR's active-reservation list. null (unknown) when the list
 * has entries but none carries a reserve_id: an unreadable list must never read as "empty".
 */
export function activeReserveIds(list: readonly unknown[]): Set<string> | null {
  const out = new Set<string>();
  for (const e of list) {
    const id = e && typeof e === 'object' ? (e as Record<string, unknown>).reserve_id : null;
    if (id !== null && id !== undefined && String(id) !== '') out.add(String(id));
  }
  if (list.length > 0 && out.size === 0) return null;
  return out;
}

/**
 * Decide what a ghost row (local 'reserved', absent from the pull) becomes.
 * - BFMR reports it cancelled / set_aside (terminalByReserveId): that status.
 * - Still in BFMR's active-reservation list: untouched (the pull just missed it).
 * - Active list unavailable (null): untouched; absence proves nothing.
 * - Otherwise: not_reserved.
 * Rows with no reserve id cannot be checked and are left alone.
 */
export function planGhostResolution(
  ghosts: readonly GhostRow[],
  terminalByReserveId: ReadonlyMap<string, string>,
  active: ReadonlySet<string> | null,
): { terminal: { id: number; status: string }[]; notReserved: number[] } {
  const terminal: { id: number; status: string }[] = [];
  const notReserved: number[] = [];
  for (const g of ghosts) {
    const rid = g.reserveId ?? (g.lineKey ? g.lineKey.split('|')[0] : '');
    if (!rid) continue;
    const t = terminalByReserveId.get(rid);
    if (t && TERMINAL_REPORTED.has(t)) { terminal.push({ id: g.id, status: t === 'canceled' ? 'cancelled' : t }); continue; }
    if (active === null || active.has(rid)) continue;
    notReserved.push(g.id);
  }
  return { terminal, notReserved };
}

export type OrderNumberPushState = 'sent' | 'not_sent' | 'no_order_number' | 'dead' | 'different_order_number' | 'not_pushable';

const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');

/** Digit-normalised, 7-digit-floor agreement of two order numbers. */
function numbersAgree(a: string, b: string): boolean {
  const shorter = a.length <= b.length ? a : b;
  return shorter.length >= 7 && (a.includes(b) || b.includes(a));
}

export const ORDER_NUMBER_STATE_LABEL: Record<OrderNumberPushState, string> = {
  sent: 'Order number on BFMR',
  not_sent: 'Order number not sent to BFMR',
  no_order_number: 'Order has no order number',
  dead: 'Not active on BFMR',
  different_order_number: 'BFMR has a different order number',
  not_pushable: 'Past the purchase step',
};

type PushRes = { status: string | null | undefined; bfmrOrderId: string | null | undefined };

/**
 * Does BFMR's row carry the order number of the order it is linked to?
 * `reservation` is the linked row; `siblings` are every other reservation linked to
 * the same order: a partial push opens a NEW purchased row and the reserved row's
 * own number is cleared by the next sync, so any sibling carrying the number means sent.
 */
export function orderNumberPushState(
  orderNumber: string | null | undefined,
  reservation: PushRes,
  siblings: readonly PushRes[] = [],
): OrderNumberPushState {
  if (isDeadReservationStatus(reservation.status)) return 'dead';
  const o = digits(orderNumber);
  if (o === '') return 'no_order_number';
  const carries = (r: PushRes) => { const d = digits(r.bfmrOrderId); return d !== '' && numbersAgree(o, d); };
  if (carries(reservation) || siblings.some(carries)) return 'sent';
  const r = digits(reservation.bfmrOrderId);
  if (r !== '') return o.length >= 7 && r.length >= 7 ? 'different_order_number' : 'not_pushable';
  // Retry is a push of the order number onto a row still at the reserve/purchase step.
  const st = norm(reservation.status);
  return st === 'reserved' || st === 'purchased' ? 'not_sent' : 'not_pushable';
}

export interface ItemCapacity { max_can_reserve?: number | string | null; remaining_reservations?: number | string | null }

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export type ReserveVerdict = 'confirmed' | 'unconfirmed' | 'unknown';

/**
 * BFMR answers the reserve POST with a 2xx even when it created nothing. Count the
 * reservation as made only when what THIS account can still reserve (max_can_reserve)
 * dropped by at least the quantity asked for. remaining_reservations is deal-wide
 * (other users' reservations move it) so it is not evidence. An item missing from the
 * read-back is 'unknown', not a failure: the caller checks the active reservations.
 */
export function reservationVerdict(before: ItemCapacity, after: ItemCapacity | null, qty: number): ReserveVerdict {
  if (!after) return 'unknown';
  const a = num(before.max_can_reserve);
  const b = num(after.max_can_reserve);
  return a !== null && b !== null && a - b >= qty ? 'confirmed' : 'unconfirmed';
}

export function reservationConfirmed(before: ItemCapacity, after: ItemCapacity | null, qty: number): boolean {
  return reservationVerdict(before, after, qty) === 'confirmed';
}

/**
 * Read the item back up to `attempts` times. confirmed as soon as one read shows the
 * drop; unconfirmed when the item was read but never dropped; unknown when it never
 * came back at all.
 */
export async function confirmReservation(opts: {
  before: ItemCapacity;
  qty: number;
  readItem: () => Promise<ItemCapacity | null>;
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ReserveVerdict> {
  const attempts = opts.attempts ?? 3;
  const delayMs = opts.delayMs ?? 1500;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  let seen = false;
  for (let i = 0; i < attempts; i++) {
    await sleep(delayMs);
    const after = await opts.readItem().catch(() => null);
    const v = reservationVerdict(opts.before, after, opts.qty);
    if (v === 'confirmed') return 'confirmed';
    if (v === 'unconfirmed') seen = true;
  }
  return seen ? 'unconfirmed' : 'unknown';
}

/** Decode an encoded id that is base64 of a plain numeric string; null for opaque ids. */
function decodedNumericId(v: string): string | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(v) || v.length < 4) return null;
  try {
    const d = Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return /^\d+$/.test(d) ? d : null;
  } catch {
    return null;
  }
}

/** item_id equals the deal page's numeric id, either as-is or in its base64-encoded form. */
function itemIdMatches(raw: unknown, itemId: number | string): boolean {
  if (raw === null || raw === undefined || String(raw) === '') return false;
  const s = String(raw);
  if (s === String(itemId)) return true;
  return decodedNumericId(s) === String(itemId);
}

/** Thrown by a reserve attempt that failed before the reserve request was sent (nothing can have been reserved). */
export class ReserveNotSentError extends Error {
  readonly reserveSent = false;
  constructor(message: string) {
    super(message);
    this.name = 'ReserveNotSentError';
  }
}

export const isReserveNotSent = (e: unknown): boolean => e instanceof ReserveNotSentError || (e as { reserveSent?: unknown } | null)?.reserveSent === false;

/**
 * Did BFMR's active-reservation list gain an entry for THIS item since `before`? Only a new
 * reserve_id whose item_id matches counts; if ids or item ids cannot be read the answer is
 * false (unconfirmed), never a guess from the list length (another item's new reservation
 * would look the same).
 */
export function activeListGrew(before: readonly unknown[], after: readonly unknown[], itemId: number | string): boolean {
  const b = activeReserveIds(before);
  const a = activeReserveIds(after);
  if (b === null || a === null) return false;
  for (const e of after) {
    const rec = e && typeof e === 'object' ? (e as Record<string, unknown>) : null;
    if (!rec) continue;
    const rid = rec.reserve_id;
    if (rid === null || rid === undefined || String(rid) === '' || b.has(String(rid))) continue;
    if (itemIdMatches(rec.item_id, itemId)) return true;
  }
  return false;
}

/** Why the submit route refuses before touching BFMR (always a 409); null when it may go on. */
export function reservationSubmitPreflight(r: { status: string | null | undefined; bfmrOrderId: string | null | undefined }): { status: 409; error: string } | null {
  const dead = reservationSubmitBlock(r.status);
  if (dead) return { status: 409, error: dead };
  if (!r.bfmrOrderId) return { status: 409, error: 'reservation has no order number yet — link it to an order (or sync from BFMR) first.' };
  return null;
}

/** Setting-key prefix under which the reserve route remembers an item whose reserve is unconfirmed. */
export const UNCONFIRMED_RESERVE_KEY_PREFIX = 'bfmr_unconfirmed_reserve:';

/** Items still blocked from Reserve Now: flagged after the last completed BFMR sync (null = none yet). */
export function pendingUnconfirmedItemIds(entries: readonly { itemId: number; at: Date }[], lastSync: Date | null): number[] {
  return entries.filter(e => lastSync === null || e.at.getTime() > lastSync.getTime()).map(e => e.itemId);
}

/** What the watcher stores after a reserve attempt that did not return reserved. */
export function watcherNotReservedUpdate(result: { unconfirmed?: boolean }): { active?: false; lastResult: string } {
  return result.unconfirmed
    ? { active: false, lastResult: 'Reserve sent but BFMR did not confirm it — check BFMR before re-enabling' }
    : { lastResult: 'No slots available' };
}

/** Reserve button outcome for the deals page. */
export function reserveResultView(data: { reserved?: boolean; available?: boolean; unconfirmed?: boolean; error?: string }): { kind: 'reserved' | 'unconfirmed' | 'failed' | 'none'; message: string } {
  if (data.error) return { kind: 'unconfirmed', message: 'Reserve request failed — check BFMR before retrying' };
  if (data.reserved) return { kind: 'reserved', message: 'Reserved!' };
  if (data.unconfirmed) return { kind: 'unconfirmed', message: 'Sent but BFMR has not confirmed it — sync or check BFMR before retrying' };
  if (data.available) return { kind: 'failed', message: 'Slots available but reservation failed — try again' };
  return { kind: 'none', message: 'No slots available' };
}
