import { pacificToUtc } from './pacificTime.ts';

// A BuyingGroup commitment's tracking upload deadline: read from the API record, kept on the commitment row, shown on
// the order pages. Pure, no I/O (lib/bgCommitmentSync.ts stores it; app/orders shows it).

/** tracking_link_state values that say there is nothing left to do. */
export const TRACKING_LINK_DONE = /^(NOT_REQUIRED|LINKED|COMPLETE|COMPLETED|DONE|SUBMITTED)$/;
/** Highlight when the deadline is this close or past. */
export const TRACKING_DUE_NEAR_MS = 2 * 86_400_000;

/** BG's "MM-DD-YYYY, HH:MM:SS" (US Pacific, like BG's other deadlines) as an instant; null when it is not one. */
export function parseBgApiDeadline(s: unknown): Date | null {
  const m = String(s ?? '').trim().match(/^(\d{1,2})-(\d{1,2})-(\d{4})(?:,?\s+(\d{1,2}):(\d{2}):(\d{2}))?$/);
  if (!m) return null;
  return pacificToUtc(+m[3], +m[1], +m[2], +(m[4] ?? 23), +(m[5] ?? 59), +(m[6] ?? 59));
}

/** What the sync stores from a commitment's raw API record: the deadline only when the deal requires tracking linked. */
export function trackingFromRecord(rec: { tracking_linked_required?: unknown; tracking_link_expiry_date?: unknown; tracking_link_state?: unknown } | null | undefined): { dueAt: Date | null; state: string | null } {
  if (!rec) return { dueAt: null, state: null };
  const state = typeof rec.tracking_link_state === 'string' && rec.tracking_link_state.trim() ? rec.tracking_link_state.trim().toUpperCase() : null;
  const dueAt = rec.tracking_linked_required === true ? parseBgApiDeadline(rec.tracking_link_expiry_date) : null;
  return { dueAt, state };
}

/**
 * The columns the sync writes. The API value wins; with none, a deadline an email gave is kept (the email is only a
 * fallback and never overwrites an API value).
 */
export function trackingDueColumns(api: { dueAt: Date | null; state: string | null }, prev: { trackingDueAt: Date | null; trackingDueSource: string | null } | null | undefined): { trackingDueAt: Date | null; trackingDueSource: string | null; trackingLinkState: string | null } {
  if (api.dueAt) return { trackingDueAt: api.dueAt, trackingDueSource: 'api', trackingLinkState: api.state };
  if (prev?.trackingDueAt && prev.trackingDueSource === 'email') return { trackingDueAt: prev.trackingDueAt, trackingDueSource: 'email', trackingLinkState: api.state };
  return { trackingDueAt: null, trackingDueSource: null, trackingLinkState: api.state };
}

/** Whether a deadline from an email should be written: the row has no API deadline (an older email deadline is replaced). */
export function shouldRecordEmailDue(row: { trackingDueSource: string | null }): boolean {
  return row.trackingDueSource !== 'api';
}

export type TrackingDueInput = {
  dueAt: Date | string | null | undefined;
  linkState?: string | null;
  /** The order's tracking was submitted to BuyingGroup. */
  submitted?: boolean;
  now?: Date;
};
export type TrackingDueInfo = {
  /** "Tracking due Dec 21" with "· Overdue" appended once passed and tracking is not linked. */
  label: string;
  linked: boolean;
  passed: boolean;
  /** Within two days or past, and not linked. */
  urgent: boolean;
  /** A line for a tooltip or the detail page. */
  detail: string;
};

const fmtDay = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' });
const fmtTime = (d: Date) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles', timeZoneName: 'short' });

/** The display state of a tracking deadline, or null when there is none. Dates are shown as Pacific, the zone BG states its deadlines in. */
export function trackingDueInfo(i: TrackingDueInput): TrackingDueInfo | null {
  if (!i.dueAt) return null;
  const due = i.dueAt instanceof Date ? i.dueAt : new Date(i.dueAt);
  if (Number.isNaN(due.getTime())) return null;
  const now = i.now ?? new Date();
  const linked = !!i.submitted || TRACKING_LINK_DONE.test(String(i.linkState ?? '').toUpperCase());
  const left = due.getTime() - now.getTime();
  const passed = left < 0;
  const urgent = !linked && left <= TRACKING_DUE_NEAR_MS;
  const day = fmtDay(due);
  return {
    label: `Tracking due ${day}${passed && !linked ? ' · Overdue' : ''}`,
    linked, passed, urgent,
    detail: `Tracking due by ${day}, ${fmtTime(due)}: ${linked ? 'tracking is linked' : 'tracking is not linked yet'}`,
  };
}

/** The tracking deadline to show for an order: the earliest one among its open commitments that have one. */
export function orderTrackingDue(
  links: readonly { commitment?: { trackingDueAt: Date | string | null; trackingLinkState: string | null; status: string } | null }[],
  submitted: boolean,
  now: Date = new Date(),
): TrackingDueInfo | null {
  let best: { at: number; state: string | null } | null = null;
  for (const l of links) {
    const c = l.commitment;
    if (!c?.trackingDueAt || !/^(ACTIVE|PARTIALLY FULFILLED)$/i.test(c.status)) continue;
    const at = new Date(c.trackingDueAt).getTime();
    if (Number.isNaN(at)) continue;
    if (!best || at < best.at) best = { at, state: c.trackingLinkState };
  }
  return best ? trackingDueInfo({ dueAt: new Date(best.at), linkState: best.state, submitted, now }) : null;
}
