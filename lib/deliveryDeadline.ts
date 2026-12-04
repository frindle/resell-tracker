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
