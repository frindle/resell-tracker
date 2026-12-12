// Decides when a BuyingGroup commitment's unlinked units are released, without I/O (the pattern of
// lib/cancelReducePlan.ts). BG's commitment records carry no edit deadline, but its save reply says
// "U can edit the count of this commitment within 320 hour(s)", which matches the records: `editable`
// stays true 12.5 days after `created_dt` and is false by 14.1 days. So the window is counted from the
// commitment's creation time (UTC, like BG's timestamps), and BG's `editable` flag is still checked
// before any edit. The window is a setting in case BG changes it.
// Deals with tracking_linked_required lock earlier: once tracking_link_expiry_date passes
// (tracking_link_state EXPIRED) BG refuses count edits on its site although `editable` stays true. So for
// those the release is also kept before that deadline, and nothing is planned once it has passed.
import { creditOnTracked } from './bgPoolCredit.ts';


export const AUTO_RELEASE_KEY = 'bg_auto_release';
export const EDIT_WINDOW_KEY = 'bg_edit_window_hours';
export const DEFAULT_WINDOW_HOURS = 320;
/** Release this long before the window ends, so a slow run still lands inside it. */
export const RELEASE_MARGIN_HOURS = 6;
/** The warning goes out this long before the release time. */
export const WARN_LEAD_HOURS = 24;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** On unless the value is exactly 'false'. */
export const autoReleaseOn = (value: string | null | undefined) => value !== 'false';

/** A whole number of hours, 1-720; the default when unset or invalid. */
export function parseWindowHours(value: string | null | undefined): number {
  const s = (value ?? '').trim();
  if (!/^\d+$/.test(s)) return DEFAULT_WINDOW_HOURS;
  const n = Number(s);
  return n >= 1 && n <= 720 ? n : DEFAULT_WINDOW_HOURS;
}

/** BG's "MM-DD-YYYY, HH:MM:SS" (or "MM-DD-YYYY") as a UTC date; null when it isn't one. */
export function parseBgDateTime(s: unknown): Date | null {
  const m = String(s ?? '').match(/^(\d{1,2})-(\d{1,2})-(\d{4})(?:,?\s+(\d{1,2}):(\d{2}):(\d{2}))?/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[3], +m[1] - 1, +m[2], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)));
  return Number.isNaN(d.getTime()) ? null : d;
}

export type AutoReleaseInput = {
  status: string;
  editable: boolean;
  dealActive: boolean;
  count: number;
  fulfilled: number;
  /** Units on order links whose order is not cancelled. */
  linkedLive: number;
  created: Date | null;
  expiry: Date | null;
  /** tracking_link_expiry_date when the deal requires tracking to be linked; null otherwise. */
  trackingDeadline?: Date | null;
  /** The deal requires tracking and its deadline has passed (tracking_link_state EXPIRED). */
  trackingExpired?: boolean;
  now: Date;
  warnedAt: Date | null;
  windowHours?: number;
};

export type AutoReleasePlan =
  | { kind: 'none' }
  | { kind: 'warn'; from: number; to: number; releaseAt: Date }
  | { kind: 'release'; from: number; to: number }
  | { kind: 'skip'; reason: string };

export function releaseTime(created: Date | null, expiry: Date | null, windowHours: number, trackingDeadline: Date | null = null): Date {
  let at = Infinity;
  if (created) at = created.getTime() + windowHours * HOUR_MS - RELEASE_MARGIN_HOURS * HOUR_MS;
  if (trackingDeadline) at = Math.min(at, trackingDeadline.getTime() - RELEASE_MARGIN_HOURS * HOUR_MS);
  if (expiry) at = Math.min(at, expiry.getTime() - DAY_MS);
  return new Date(at);
}

export function planAutoRelease(i: AutoReleaseInput): AutoReleasePlan {
  const backed = Math.max(i.fulfilled, i.linkedLive);
  if (!(i.count > backed)) return { kind: 'none' };
  if (i.status !== 'ACTIVE' && i.status !== 'PARTIALLY FULFILLED') return { kind: 'skip', reason: `status ${i.status || 'unknown'}` };
  if (!i.dealActive) return { kind: 'skip', reason: 'deal closed' };
  if (!i.editable) return { kind: 'skip', reason: 'not editable' };
  if (i.trackingExpired) return { kind: 'skip', reason: 'tracking deadline passed' };
  const trackingDeadline = i.trackingDeadline ?? null;
  if (!i.created && !trackingDeadline) return { kind: 'skip', reason: 'no creation time' };
  const releaseAt = releaseTime(i.created, i.expiry, i.windowHours ?? DEFAULT_WINDOW_HOURS, trackingDeadline);
  const now = i.now.getTime();
  if (now >= releaseAt.getTime()) return { kind: 'release', from: i.count, to: backed };
  if (now >= releaseAt.getTime() - WARN_LEAD_HOURS * HOUR_MS && !i.warnedAt) return { kind: 'warn', from: i.count, to: backed, releaseAt };
  return { kind: 'none' };
}

export type PoolMember = {
  key: number;
  /** ACTIVE / PARTIALLY FULFILLED: still able to take units. Closed ones (FULFILLED, EXPIRED) only count what BG credited. */
  open: boolean;
  count: number;
  fulfilled: number;
  price: number;
  created: Date | null;
  /** Reached its release (or warn) time and passed every other guard. */
  due: boolean;
};

/**
 * BG credits a deal's shipped units to the deal's oldest open commitment, not to the one an order is linked
 * to, so the deal is judged as one pool. need = live linked units on any commitment of the deal minus what
 * BG credited on closed ones (at most the linked units that have tracking: BG only credits shipped units), never below what the open ones show fulfilled; surplus = open counts - need.
 * Due commitments give up the surplus lowest price first, then oldest, each by at most count - fulfilled.
 * Returns the units to cut per due member key.
 */
export function poolCuts(members: PoolMember[], linkedLive: number, linkedTracked = linkedLive): Map<number, number> {
  const open = members.filter(m => m.open);
  const closedCredited = members.filter(m => !m.open).reduce((n, m) => n + m.fulfilled, 0);
  const need = Math.max(linkedLive - creditOnTracked(closedCredited, linkedTracked), open.reduce((n, m) => n + m.fulfilled, 0));
  let surplus = open.reduce((n, m) => n + m.count, 0) - need;
  const cuts = new Map<number, number>();
  const t = (d: Date | null) => d?.getTime() ?? Infinity;
  for (const m of open.filter(m => m.due).sort((a, b) => a.price - b.price || t(a.created) - t(b.created))) {
    const cut = Math.max(0, Math.min(surplus, m.count - m.fulfilled));
    cuts.set(m.key, cut);
    surplus -= cut;
  }
  return cuts;
}
