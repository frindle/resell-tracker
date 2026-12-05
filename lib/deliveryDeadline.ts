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

/** Every deadline day the live links give (the candidates an order's deadline may equal). */
export function linkDeadlineDays(links: DeadlineLinks): Date[] {
  return [
    ...(links.bg ?? []),
    ...(links.bigsky ?? []),
    ...(links.bfmrRaw ?? []).map(bfmrTrackingDeadline),
  ].filter(valid);
}

/**
 * What a refresh should do with the order's deadline: `undefined` = leave it, otherwise the value to store
 * (the soonest live-link deadline, or null when no link has one). A hand-edited deadline is never touched. `setByRefresh`
 * is Order.deadlineFromLinks: a stored deadline is only changed or cleared when link refresh itself wrote it (a typed,
 * imported or legacy value is left alone), and then it always equals the soonest live-link deadline, so a later-added
 * earlier link moves it. A blank deadline may always be filled.
 */
export function deadlineRefresh(current: Date | null | undefined, links: DeadlineLinks, userEdited: boolean, setByRefresh: boolean): Date | null | undefined {
  if (userEdited) return undefined;
  if (current != null && !setByRefresh) return undefined;
  const days = linkDeadlineDays(links);
  const next = days.length ? days.reduce((a, b) => (b.getTime() < a.getTime() ? b : a)) : null;
  if ((current?.getTime() ?? null) === (next?.getTime() ?? null)) return undefined;
  return next;
}

/** The field list to store after a form save: adds 'deliveryDeadline' when the save changed that date. */
export function withDeadlineEdit(fields: readonly string[], stored: Date | null | undefined, incoming: Date | null): string[] {
  const changed = (stored?.getTime() ?? null) !== (incoming?.getTime() ?? null);
  return changed && !fields.includes('deliveryDeadline') ? [...fields, 'deliveryDeadline'] : [...fields];
}

/**
 * What a form save does with the deadline: it writes (and records a user edit) only when the body carries a
 * deliveryDeadline that differs, by calendar day, from the stored value. A body without the key, an unreadable value
 * or the same day leaves both the deadline and the field list alone, so a link or the backfill that filled the
 * deadline after the form loaded is not wiped by an unrelated save. An empty value clears it (and counts as an edit).
 */
export function deadlineSavePlan(fields: readonly string[], stored: Date | null | undefined, body: unknown): { write: boolean; value: Date | null; fields: string[] } {
  const none = { write: false, value: null, fields: [...fields] };
  if (typeof body !== 'object' || body == null || !('deliveryDeadline' in body)) return none;
  const raw = (body as { deliveryDeadline?: unknown }).deliveryDeadline;
  let value: Date | null;
  if (raw == null || raw === '') value = null;
  else {
    const d = new Date(raw as string);
    if (!Number.isFinite(d.getTime())) return none;
    value = d;
  }
  const day = (d: Date | null | undefined) => (d && Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null);
  if (day(value) === day(stored)) return none;
  return { write: true, value, fields: fields.includes('deliveryDeadline') ? [...fields] : [...fields, 'deliveryDeadline'] };
}

/** The calendar day a stored deadline (00:00 UTC) stands for, as YYYY-MM-DD: read in UTC, never the server's zone. */
export function deadlineDayStr(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** One reminder line for an order that owes a shipment: the stored day, never a zone-shifted one. */
export function deadlineLine(label: string, deadline: Date, overdue: boolean): string {
  return overdue ? `OVERDUE: ${label} (was due ${deadlineDayStr(deadline)})` : `Due ${deadlineDayStr(deadline)}: ${label}`;
}

/** BG commitment statuses that give no deadline: the deal is gone. */
export const BG_DEAD_STATUSES: readonly string[] = ['VOIDED', 'EXPIRED'];
/** BigSky commitment statuses that give no deadline (its live ones are UNFULFILLED / FULFILLED / EXCEEDED). */
export const BIGSKY_DEAD_STATUSES: readonly string[] = ['CANCELLED', 'CANCELED', 'EXPIRED', 'CLOSED'];
const deadIn = (list: readonly string[], status: string | null | undefined) => list.includes(String(status ?? '').trim().toUpperCase());
export const bgLive = (status: string | null | undefined) => !deadIn(BG_DEAD_STATUSES, status);
export const bigskyLive = (status: string | null | undefined) => !deadIn(BIGSKY_DEAD_STATUSES, status);

const DAY_MS = 24 * 60 * 60 * 1000;

/** The group's day ends in this zone (BFMR's "12/09/2026 23:59:59" is Pacific). The one time-zone rule for deadlines. */
export const DEADLINE_TZ = 'America/Los_Angeles';
const LA_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: DEADLINE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Today's calendar day in the group's zone, as 00:00 UTC of that day (comparable with a stored deadline). */
export function deadlineToday(now: number = Date.now()): Date {
  const [y, m, d] = LA_DAY.format(new Date(now)).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/**
 * Whole calendar days from today (group's zone) to the stored deadline day: 0 = due today, negative = overdue.
 * Null for an unreadable deadline. Overdue, due-today and days-left everywhere (chip, reminder, digest) come from this.
 */
export function deadlineDaysLeft(deadline: Date | string | number, now: number = Date.now()): number | null {
  const t = new Date(deadline).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.round((t - deadlineToday(now).getTime()) / DAY_MS);
}

/** A deadline day runs to the end of that day in the group's zone, so it is overdue only once that day is behind us. */
export function deadlinePassed(deadline: Date | string | number, now: number = Date.now()): boolean {
  const left = deadlineDaysLeft(deadline, now);
  return left != null && left < 0;
}

/** Deadlines before this are overdue at `now` (for a database `lt` filter). */
export function overdueCutoff(now: Date): Date {
  return deadlineToday(now.getTime());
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
