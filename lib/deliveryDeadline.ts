// The group's ship-by day for an order, taken from the commitments or reservations it is linked to.
// Pure: lib/deliveryDeadlineDb.ts loads the links and writes the result. Days are calendar days held as
// 00:00 UTC (the way BG's expiryDay is stored).

export type DeadlineLinks = {
  /** BG commitment expiryDay, one per live link. */
  bg?: readonly (Date | null | undefined)[];
  /** BigSky commitment dealExpiration, one per link. */
  bigsky?: readonly (Date | null | undefined)[];
  /** BFMR reservation raw JSON strings, one per link. */
  bfmrRaw?: readonly (string | null | undefined)[];
};

const BFMR_DAY_RE = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\s*$/;

/**
 * The tracking deadline of a BFMR reservation from its raw JSON: `tracking_deadline`, a string like
 * "MM/DD/YYYY HH:MM:SS" (US order, no zone), read as that calendar day. `order_deadline` is a number, not a date,
 * and is ignored. Null for anything missing or unreadable.
 */
export function bfmrTrackingDeadline(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  let d: unknown;
  try { d = JSON.parse(raw); } catch { return null; }
  const s = typeof d === 'object' && d ? (d as { tracking_deadline?: unknown }).tracking_deadline : null;
  if (typeof s !== 'string') return null;
  const m = BFMR_DAY_RE.exec(s);
  if (!m) return null;
  const [mo, day, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, day));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === day ? dt : null;
}

const valid = (d: Date | null | undefined): d is Date => d instanceof Date && Number.isFinite(d.getTime());

/**
 * The deadline to store on an order: the earliest across all its linked commitments, or null when none has one.
 * `current` is the order's own value: a value already there is never replaced (null is returned = no change).
 */
export function deadlineToFill(current: Date | null | undefined, links: DeadlineLinks): Date | null {
  if (current != null) return null;
  const all = [
    ...(links.bg ?? []),
    ...(links.bigsky ?? []),
    ...(links.bfmrRaw ?? []).map(bfmrTrackingDeadline),
  ].filter(valid);
  if (!all.length) return null;
  return all.reduce((a, b) => (b.getTime() < a.getTime() ? b : a));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A deadline day is stored as 00:00 UTC but runs to the end of that day (BFMR says "12/09/2026 23:59:59"), so it is
 * overdue only once the whole day is behind us, not at its first instant.
 */
export function deadlinePassed(deadline: Date | string | number, now: number = Date.now()): boolean {
  const t = new Date(deadline).getTime();
  return Number.isFinite(t) && t + DAY_MS <= now;
}

/** The oldest `deadline` that is overdue at `now` (for a database `lt` filter). */
export function overdueCutoff(now: Date): Date {
  return new Date(now.getTime() - DAY_MS);
}

/** bfmrStatus values that mean the group already has the item (the same set lib/paymentStatus.ts calls processed). */
const GROUP_HAS_IT = ['received', 'pkg_received', 'pkg received', 'processed', 'paid', 'payment_sent', 'complete', 'completed'];

/**
 * Orders that still owe a shipment, as a where clause: not cancelled, lost, paid or part-paid (BG paid anything),
 * synced as sold, credited or processed by the group, received, or carrying a BFMR link that has tracking. The deadline
 * backfill, the daily Pushover and the digest all use it, so an order that is done never turns up as OVERDUE.
 * Tracking on the order itself is checked by each caller (the backfill and the reminders already do).
 */
export function stillOwesShipmentWhere() {
  return {
    cancelled: false,
    lost: false,
    salePriceSynced: false,
    bgCredited: false,
    bfmrReceived: false,
    AND: [
      { OR: [{ bgPaidAmount: null }, { bgPaidAmount: { lte: 0 } }] },
      { OR: [{ bfmrStatus: null }, { bfmrStatus: { notIn: GROUP_HAS_IT } }] },
      { bfmrLinks: { none: { trackingNumber: { not: null } } } },
    ],
  };
}
