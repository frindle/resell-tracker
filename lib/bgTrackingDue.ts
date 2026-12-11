import { parseBgDateTime } from './bgAutoRelease.ts';

// A BuyingGroup commitment's tracking upload deadline: read from the API record, kept on the commitment row, shown on
// the order pages. Pure, no I/O (lib/bgCommitmentSync.ts stores it; app/orders shows it).

/** tracking_link_state values that say there is nothing left to do. */
export const TRACKING_LINK_DONE = /^(NOT_REQUIRED|LINKED|COMPLETE|COMPLETED|DONE|SUBMITTED)$/;
/** Highlight when the deadline is this close or past. */
export const TRACKING_DUE_NEAR_MS = 2 * 86_400_000;

/** What the sync stores from a commitment's raw API record: the deadline only when the deal requires tracking linked. */
export function trackingFromRecord(rec: { tracking_linked_required?: unknown; tracking_link_expiry_date?: unknown; tracking_link_state?: unknown } | null | undefined): { dueAt: Date | null; state: string | null } {
  if (!rec) return { dueAt: null, state: null };
  const state = typeof rec.tracking_link_state === 'string' && rec.tracking_link_state.trim() ? rec.tracking_link_state.trim().toUpperCase() : null;
  const dueAt = rec.tracking_linked_required === true ? parseBgDateTime(rec.tracking_link_expiry_date) : null;
  return { dueAt, state };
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

// Same instant and format as the auto-release warning (lib/bgAutoReleaseRun.ts laTime).
const fmtDay = (d: Date) => d.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' });
const fmtTime = (d: Date) => d.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) + ' PT';

/** The display state of a tracking deadline, or null when there is none. Shown in Pacific like the auto-release warning. */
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
