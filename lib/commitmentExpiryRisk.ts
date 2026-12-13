// "We are going to miss this commitment's deadline" flags. Pure, no I/O: lib/commitmentExpiryRiskDb.ts loads the
// rows and calls these.
//
// Every group shows an expiry on its commitments or reservations. A commitment is at risk when units are still needed
// and the deadline is inside the window (default 3 days) or already past while the row is still open.
//
// Units still needed = committed - covered. BuyingGroup: covered = max(fulfilled, units on linked orders that already
// have tracking): the group counts `fulfilled` as a SUBSET of the units on linked orders (a link stays after the group
// counts it received), so the two are never added. BigSky: `fulfilled` is scans, and a scan that matched a tracker
// order is already that order's units, so covered = fulfilled + covering units on linked orders no scan filled
// (plannedUnits, as app/api/bigsky/commitments/route.ts). A linked order with tracking only counts when its stored delivery ETA is not after the
// deadline; one that is stored as arriving late leaves its units uncovered, with the cause "shipped, may arrive late".
//
// A past deadline only flags while it is at most the window (N days) past: older rows are stale data (BigSky never
// closes an UNFULFILLED commitment), not something still actionable.

import { plannedUnits } from './bigskyCommitments.ts';

export type RiskGroup = 'buyinggroup' | 'bigsky' | 'bfmr';
export type RiskCause = 'not_ordered' | 'ordered_not_shipped' | 'shipped_late' | 'tracking_not_submitted';
/** What the deadline is: the group's expiry day, BFMR's tracking deadline, or BFMR's order deadline. */
export type DeadlineKind = 'expiry' | 'tracking' | 'order';

export const DEFAULT_RISK_WINDOW_DAYS = 3;
export const RISK_WINDOW_SETTING = 'commitment_expiry_risk_days';
const MAX_WINDOW_DAYS = 30;
const DAY_MS = 86400000;

export const CAUSE_LABEL: Record<RiskCause, string> = {
  not_ordered: 'not ordered yet',
  ordered_not_shipped: 'ordered, not shipped',
  shipped_late: 'shipped, may arrive late',
  tracking_not_submitted: 'tracking not submitted',
};

export type RiskLinkedOrder = {
  orderId: number;
  units: number;
  /** Tracking number on the order, or the order is locked as done. */
  hasTracking: boolean;
  /** The merchant's stored expected delivery (end of the range), when we have one. */
  etaEnd?: Date | null;
  /** The carrier says every tracking number on the order is delivered: it covers whatever its merchant ETA says. */
  delivered?: boolean;
};

export type RiskInput = {
  group: RiskGroup;
  /** The row's own id in the tracker. */
  id: number;
  label: string;
  /** The group's status value for the row. */
  status: string;
  /** Units committed (BFMR: the reservation qty). */
  committed: number;
  /** Units the group already counts as delivered/received. */
  fulfilled: number;
  deadline: Date | null;
  deadlineKind: DeadlineKind;
  /** Linked orders that are neither cancelled nor lost. */
  linked: RiskLinkedOrder[];
  /** The units are already ordered even with no linked order (BFMR purchased or an order id): never "not ordered yet". */
  ordered?: boolean;
  /** BigSky: ids of the orders a scan already filled for this commitment (their units are inside `fulfilled`). */
  filledOrderIds?: ReadonlySet<number>;
  /** False for a BFMR tracking deadline: tracking on the order does not meet it until BFMR has it. */
  trackedCounts?: boolean;
};

export type CommitmentRisk = {
  group: RiskGroup;
  id: number;
  label: string;
  cause: RiskCause;
  deadlineKind: DeadlineKind;
  /** The deadline's calendar day, YYYY-MM-DD. */
  deadlineDay: string;
  /** Days left (0 = due today); negative once past. */
  daysLeft: number;
  overdue: boolean;
  unitsNeeded: number;
  /** Ids of the linked orders that still need something (not shipped, late or tracking not at BFMR), for the digest's order links. Orders that already cover their units are left out. */
  orderIds: number[];
};

const upper = (s: string) => s.trim().toUpperCase();
const lower = (s: string) => s.trim().toLowerCase();

/** BuyingGroup commitments that are still open (as lib/bgCommitmentLinkable.ts). */
export const BG_OPEN = new Set(['ACTIVE', 'PARTIALLY FULFILLED']);
/** BigSky: FULFILLED and EXCEEDED are done. */
export const BIGSKY_OPEN = new Set(['UNFULFILLED']);
/** BFMR statuses that are done, cancelled or already received by BFMR (lib/bfmr.ts). */
export const BFMR_DONE = new Set([
  'cancelled', 'returned', 'return', 'set_aside', 'closed', 'deadline',
  'paid', 'payment_sent', 'complete', 'completed', 'processed', 'pkg received', 'pkg_received', 'received',
]);

/** BFMR statuses that mean the units are already bought (the open ones; the rest are in BFMR_DONE). */
export const BFMR_ORDERED = new Set(['purchased', 'shipped', 'processed', 'pkg_received']);

export function isOpenStatus(group: RiskGroup, status: string): boolean {
  if (group === 'buyinggroup') return BG_OPEN.has(upper(status));
  if (group === 'bigsky') return BIGSKY_OPEN.has(upper(status));
  return !BFMR_DONE.has(lower(status));
}

/** The user's window setting: whole days 0-30, else the default. */
export function parseRiskWindow(v: string | null | undefined): number {
  if (v == null || v.trim() === '') return DEFAULT_RISK_WINDOW_DAYS;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= MAX_WINDOW_DAYS ? n : DEFAULT_RISK_WINDOW_DAYS;
}

function pacificDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/** A group's expiry is a calendar day stored as midnight UTC: that date. Any other instant: its Pacific date. */
export function deadlineDay(d: Date): string {
  return d.getTime() % DAY_MS === 0 ? d.toISOString().slice(0, 10) : pacificDay(d.getTime());
}

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;

/**
 * Parses a BFMR deadline field (ISO or plain date); null when absent or not a date. Numbers are ignored on purpose:
 * nothing in the repo (sync code, fixtures) shows whether BFMR ever sends order_deadline / tracking_deadline as epoch
 * seconds or milliseconds, so they are not guessed at.
 */
export function parseDeadline(v: unknown): Date | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = Date.parse(v.trim());
  return Number.isNaN(t) ? null : new Date(t);
}

/** The risk for one row, or null when it is not at risk. */
export function commitmentRisk(it: RiskInput, now: Date, windowDays: number = DEFAULT_RISK_WINDOW_DAYS): CommitmentRisk | null {
  if (!it.deadline || !isOpenStatus(it.group, it.status)) return null;
  const day = deadlineDay(it.deadline);
  const daysLeft = dayNumber(day) - dayNumber(pacificDay(now.getTime()));
  if (daysLeft > windowDays || daysLeft < -windowDays) return null;

  const trackedCounts = it.trackedCounts !== false;
  const onTime = (l: RiskLinkedOrder) => l.delivered || !l.etaEnd || deadlineDay(l.etaEnd) <= day;
  const sky = it.group === 'bigsky';
  const filled = it.filledOrderIds ?? new Set<number>();
  // BigSky: orders a scan filled are inside `fulfilled`, so only the others add to it.
  const live = sky ? it.linked.filter(l => !filled.has(l.orderId)) : it.linked;
  const sum = (ls: readonly RiskLinkedOrder[]) => ls.reduce((s, l) => s + l.units, 0);
  const coveringLinks = trackedCounts ? it.linked.filter(l => l.hasTracking && onTime(l)) : [];
  const units = (ls: readonly RiskLinkedOrder[]) => (sky ? plannedUnits(ls.map(l => ({ orderId: l.orderId, quantity: l.units })), filled) : sum(ls));
  const covered = sky ? it.fulfilled + units(coveringLinks) : Math.max(it.fulfilled, units(coveringLinks));
  const needed = it.committed - Math.min(covered, it.committed);
  if (needed <= 0) return null;

  const orderedUnits = sky ? it.fulfilled + units(it.linked) : Math.max(it.fulfilled, units(it.linked));
  const untracked = sum(live.filter(l => !l.hasTracking));
  const late = sum(live.filter(l => l.hasTracking && !onTime(l)));
  let cause: RiskCause;
  if (!it.ordered && it.committed - orderedUnits > 0) cause = 'not_ordered';
  else if (untracked > 0) cause = 'ordered_not_shipped';
  else if (late > 0 && trackedCounts) cause = 'shipped_late';
  else cause = 'tracking_not_submitted';

  return {
    group: it.group, id: it.id, label: it.label, cause, deadlineKind: it.deadlineKind,
    deadlineDay: day, daysLeft, overdue: daysLeft < 0, unitsNeeded: needed, orderIds: it.linked.filter(l => !coveringLinks.includes(l)).map(l => l.orderId),
  };
}

/** Risks for many rows, the soonest deadline first. */
export function commitmentRisks(items: readonly RiskInput[], now: Date, windowDays: number = DEFAULT_RISK_WINDOW_DAYS): CommitmentRisk[] {
  // A BFMR reservation can bring two inputs (order deadline, tracking deadline): it shows once, on its soonest deadline (units add up when both fall on the same day).
  const best = new Map<string, CommitmentRisk>();
  for (const it of items) {
    const r = commitmentRisk(it, now, windowDays);
    if (!r) continue;
    const key = `${r.group}:${r.id}`;
    const have = best.get(key);
    if (!have || r.daysLeft < have.daysLeft) best.set(key, r);
    else if (r.daysLeft === have.daysLeft) best.set(key, { ...have, unitsNeeded: have.unitsNeeded + r.unitsNeeded, orderIds: [...have.orderIds, ...r.orderIds] });
  }
  const out = [...best.values()];
  return out.sort((a, b) => a.daysLeft - b.daysLeft || a.group.localeCompare(b.group) || a.id - b.id);
}

export type BfmrRiskRow = {
  id: number;
  label: string;
  status: string;
  qty: number;
  /** BFMR has a tracking number on the reservation row itself: nothing is outstanding. */
  trackingSubmitted: boolean;
  /** Units already covered by shipments we submitted to BFMR (sum of their quantities). */
  submittedQty?: number;
  /** BFMR's own order id for the reservation (set once it is purchased). */
  bfmrOrderId?: string | null;
  trackingDeadline: Date | null;
  orderDeadline: Date | null;
  linked: RiskLinkedOrder[];
};

/**
 * One reservation as 0-2 RiskInputs, one per deadline that applies. Units not yet ordered (qty minus the units on linked
 * orders, none when BFMR already shows it purchased) are judged against BFMR's order deadline (the tracking deadline when
 * it has no order deadline). Units ordered but not yet tracked at BFMR are judged against the tracking deadline. A
 * reservation missing one deadline is still judged on the other; with neither, it yields nothing (the caller counts it).
 */
export function bfmrRiskInputs(r: BfmrRiskRow): RiskInput[] {
  const remaining = r.qty - Math.max(0, r.submittedQty ?? 0);
  if (r.trackingSubmitted || remaining <= 0) return [];
  const base = { group: 'bfmr' as const, id: r.id, label: r.label, status: r.status, fulfilled: 0 };
  // `shipped`/`processed`/`pkg_received` mean the buyer already sent it on (processed and pkg_received are already done above).
  const ordered = BFMR_ORDERED.has(lower(r.status)) || !!r.bfmrOrderId?.trim();
  const linkedUnits = r.linked.reduce((s, l) => s + l.units, 0);
  const unordered = ordered ? 0 : Math.max(0, remaining - linkedUnits);
  const inTransit = remaining - unordered;
  const out: RiskInput[] = [];
  if (unordered > 0) {
    if (r.orderDeadline) out.push({ ...base, committed: unordered, deadline: r.orderDeadline, deadlineKind: 'order', linked: [], ordered: false });
    else if (r.trackingDeadline) out.push({ ...base, committed: unordered, deadline: r.trackingDeadline, deadlineKind: 'tracking', linked: [], trackedCounts: false, ordered: false });
  }
  if (inTransit > 0 && r.trackingDeadline) {
    out.push({ ...base, committed: inTransit, deadline: r.trackingDeadline, deadlineKind: 'tracking', linked: r.linked, trackedCounts: false, ordered: true });
  }
  return out;
}

const GROUP_LABEL: Record<RiskGroup, string> = { buyinggroup: 'BuyingGroup', bigsky: 'BigSky', bfmr: 'BFMR' };
export const riskGroupLabel = (g: RiskGroup) => GROUP_LABEL[g];

/** A short badge text: "Due in 2d: not ordered yet (3 units)" / "Past deadline 1d ago: ...". */
export function riskText(r: CommitmentRisk): string {
  const when = r.daysLeft < 0 ? `Past deadline ${-r.daysLeft}d ago` : r.daysLeft === 0 ? 'Due today' : `Due in ${r.daysLeft}d`;
  return `${when}: ${CAUSE_LABEL[r.cause]} (${r.unitsNeeded} ${r.unitsNeeded === 1 ? 'unit' : 'units'})`;
}

const GROUP_PAGE: Record<RiskGroup, string> = { buyinggroup: '/buyinggroup/commitments', bigsky: '/bigsky', bfmr: '/bfmr/reservations' };
const MAX_DIGEST_ORDERS = 8;

/** Digest line (the queue refuses names, amounts and numbers of 6+ digits): counts, the at-risk orders as #id (the digest links them), and the group page for risks with no order yet. Null when nothing is at risk. */
export function riskDigestLine(risks: readonly CommitmentRisk[]): string | null {
  if (risks.length === 0) return null;
  const by = new Map<RiskGroup, number>();
  for (const r of risks) by.set(r.group, (by.get(r.group) ?? 0) + 1);
  const parts = [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([g, n]) => `${GROUP_LABEL[g]} ${n}`);
  const past = risks.filter(r => r.overdue).length;
  const n = risks.length;
  const ids = [...new Set(risks.flatMap(r => r.orderIds))];
  const pages = [...new Set(risks.filter(r => r.cause === 'not_ordered').map(r => GROUP_PAGE[r.group]))];
  let tail = '';
  if (ids.length) tail += ` Orders ${ids.slice(0, MAX_DIGEST_ORDERS).map(i => `#${i}`).join(' ')}${ids.length > MAX_DIGEST_ORDERS ? ` +${ids.length - MAX_DIGEST_ORDERS} more` : ''}.`;
  if (pages.length) tail += ` Not ordered yet, see ${pages.join(' ')} (the commitment pages).`;
  return `ALERT ${n} ${n === 1 ? 'commitment' : 'commitments'} may miss the deadline (${parts.join(', ')})${past ? `, ${past} already past` : ''}.${tail || ' Open the group commitment pages.'}`;
}

/** One Pushover line for a risk. */
export const riskPushLine = (r: CommitmentRisk) => `${GROUP_LABEL[r.group]} ${r.label.slice(0, 50)}: ${riskText(r).replace(/^Due in /, 'due in ')}`;

/** Pushover lines, one per risk (at most `max`), then "+N more". */
export function riskPushLines(risks: readonly CommitmentRisk[], max = 5): string[] {
  const out = risks.slice(0, max).map(riskPushLine);
  if (risks.length > max) out.push(`+${risks.length - max} more at-risk commitments`);
  return out;
}
