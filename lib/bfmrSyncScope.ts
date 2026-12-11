import type { TrackerFilter } from './bfmr';

export type BfmrSyncScope = 'all' | 'pending' | 'open';

/**
 * The exact 13-value BFMR tracker status enum that the sync-reservations route
 * pages over, in this order. Pure data -- no imports, no functions.
 */
export const BFMR_ALL_TRACKER_STATUSES = ['purchased', 'reserved', 'return', 'payment_error', 'shipped', 'processed', 'set_aside', 'paid', 'cancelled', 'returned', 'closed', 'deadline', 'pkg_received'] as const;

/** One of the 13 tracker statuses above. */
export type BfmrTrackerStatus = (typeof BFMR_ALL_TRACKER_STATUSES)[number];

/**
 * Statuses that can still change. paid and the terminal ones (cancelled, returned,
 * return, set_aside, closed) are NOT pulled by the normal sync: a reservation that
 * drops out of this set is looked up individually by order number instead (see
 * lib/bfmrVanished.ts), so the normal pull stays small.
 */
export const BFMR_OPEN_TRACKER_STATUSES = ['purchased', 'reserved', 'payment_error', 'shipped', 'processed', 'deadline', 'pkg_received'] as const;

const DEFAULT_BFMR_SYNC_SCOPE: BfmrSyncScope = 'all';

/**
 * Coerce an untrusted raw sync-scope value (query string / localStorage) into
 * a valid scope. Strict, case-sensitive equality; anything else falls back to
 * the default. Never throws.
 */
export function parseBfmrSyncScope(raw: unknown): BfmrSyncScope {
  if (raw === 'all' || raw === 'pending' || raw === 'open') {
    return raw;
  }
  return DEFAULT_BFMR_SYNC_SCOPE;
}

/** A BFMR /my-tracker filter, as accepted by getMyTracker. */
export type BfmrTrackerFilter = TrackerFilter;

const ALL_SCOPE_FILTER: BfmrTrackerFilter = { status: BFMR_ALL_TRACKER_STATUSES.join(','), page_size: 200 };
const OPEN_SCOPE_FILTER: BfmrTrackerFilter = { status: BFMR_OPEN_TRACKER_STATUSES.join(','), page_size: 200 };
const NARROW_SCOPE_FILTER: BfmrTrackerFilter = { quick_filter: 'action_needed', page_size: 200 };

export function resolveBfmrSyncPlan(scope: BfmrSyncScope): { filters: BfmrTrackerFilter[]; runWebBackfill: boolean; runStaleLinkScan: boolean; runAutoLink: boolean } {
  if (scope === 'open') {
    return { filters: [OPEN_SCOPE_FILTER], runWebBackfill: true, runStaleLinkScan: true, runAutoLink: true };
  }
  if (scope === 'all') {
    return { filters: [ALL_SCOPE_FILTER], runWebBackfill: true, runStaleLinkScan: true, runAutoLink: true };
  }
  return { filters: [NARROW_SCOPE_FILTER], runWebBackfill: false, runStaleLinkScan: false, runAutoLink: true };
}

/**
 * Only a pull that returns every open line may judge a local row "missing". The narrow
 * 'pending' pull (action_needed only) leaves most rows out, so it must never mark one.
 */
export function isFullPullScope(scope: BfmrSyncScope): boolean {
  return scope === 'open' || scope === 'all';
}
