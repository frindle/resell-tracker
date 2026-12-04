// "We are going to miss this commitment's deadline" flags. Pure, no I/O: lib/commitmentExpiryRiskDb.ts loads the
// rows and calls these.
//
// Every group shows an expiry on its commitments or reservations. A commitment is at risk when units are still needed
// and the deadline is inside the window (default 3 days) or already past while the row is still open.
//
// Units still needed = committed - fulfilled/received - units on linked orders that already have tracking. A linked
// order with tracking only counts when its stored delivery ETA is not after the deadline; one that is stored as
// arriving late leaves its units uncovered, with the cause "shipped, may arrive late".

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
};

const upper = (s: string) => s.trim().toUpperCase();
const lower = (s: string) => s.trim().toLowerCase();

/** BuyingGroup commitments that are still open (as lib/bgCommitmentLinkable.ts). */
export const BG_OPEN = new Set(['ACTIVE', 'PARTIALLY FULFILLED']);
/** BigSky: FULFILLED and EXCEEDED are done. */
export const BIGSKY_OPEN = new Set(['UNFULFILLED']);
/** BFMR statuses that are done, cancelled or already received by BFMR (lib/bfmr.ts). */
export const BFMR_DONE = new Set([
  'cancelled', 'returned', 'return', 'set_aside', 'closed',
  'paid', 'payment_sent', 'complete', 'completed', 'processed', 'pkg received', 'pkg_received', 'received',
]);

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

/** Parses a BFMR deadline field (ISO or plain date); null when absent or not a date. */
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
  if (daysLeft > windowDays) return null;

  const trackedCounts = it.trackedCounts !== false;
  const onTime = (l: RiskLinkedOrder) => !l.etaEnd || deadlineDay(l.etaEnd) <= day;
  const covering = trackedCounts ? it.linked.filter(l => l.hasTracking && onTime(l)).reduce((s, l) => s + l.units, 0) : 0;
  const needed = it.committed - it.fulfilled - covering;
  if (needed <= 0) return null;

  const linkedUnits = it.linked.reduce((s, l) => s + l.units, 0);
  const untracked = it.linked.filter(l => !l.hasTracking).reduce((s, l) => s + l.units, 0);
  const late = it.linked.filter(l => l.hasTracking && !onTime(l)).reduce((s, l) => s + l.units, 0);
  let cause: RiskCause;
  if (it.committed - it.fulfilled - linkedUnits > 0) cause = 'not_ordered';
  else if (untracked > 0) cause = 'ordered_not_shipped';
  else if (late > 0 && trackedCounts) cause = 'shipped_late';
  else cause = 'tracking_not_submitted';

  return {
    group: it.group, id: it.id, label: it.label, cause, deadlineKind: it.deadlineKind,
    deadlineDay: day, daysLeft, overdue: daysLeft < 0, unitsNeeded: needed,
  };
}

/** Risks for many rows, the soonest deadline first. */
export function commitmentRisks(items: readonly RiskInput[], now: Date, windowDays: number = DEFAULT_RISK_WINDOW_DAYS): CommitmentRisk[] {
  const out: CommitmentRisk[] = [];
  for (const it of items) { const r = commitmentRisk(it, now, windowDays); if (r) out.push(r); }
  return out.sort((a, b) => a.daysLeft - b.daysLeft || a.group.localeCompare(b.group) || a.id - b.id);
}

export type BfmrRiskRow = {
  id: number;
  label: string;
  status: string;
  qty: number;
  /** BFMR has a tracking number for it (own field or a shipment we submitted). */
  trackingSubmitted: boolean;
  trackingDeadline: Date | null;
  orderDeadline: Date | null;
  linked: RiskLinkedOrder[];
};

/**
 * One reservation as a RiskInput. No order linked yet: BFMR's order deadline (the tracking deadline when it has no
 * order deadline). Linked but BFMR has no tracking yet: the tracking deadline. Otherwise nothing is outstanding.
 */
export function bfmrRiskInput(r: BfmrRiskRow): RiskInput | null {
  const base = { group: 'bfmr' as const, id: r.id, label: r.label, status: r.status, committed: r.qty, fulfilled: 0 };
  if (r.linked.length === 0) {
    if (r.orderDeadline) return { ...base, deadline: r.orderDeadline, deadlineKind: 'order', linked: [] };
    if (r.trackingDeadline && !r.trackingSubmitted) return { ...base, deadline: r.trackingDeadline, deadlineKind: 'tracking', linked: [], trackedCounts: false };
    return null;
  }
  if (r.trackingSubmitted || !r.trackingDeadline) return null;
  return { ...base, deadline: r.trackingDeadline, deadlineKind: 'tracking', linked: r.linked, trackedCounts: false };
}

const GROUP_LABEL: Record<RiskGroup, string> = { buyinggroup: 'BuyingGroup', bigsky: 'BigSky', bfmr: 'BFMR' };
export const riskGroupLabel = (g: RiskGroup) => GROUP_LABEL[g];

/** A short badge text: "Due in 2d: not ordered yet (3 units)" / "Past deadline 1d ago: ...". */
export function riskText(r: CommitmentRisk): string {
  const when = r.daysLeft < 0 ? `Past deadline ${-r.daysLeft}d ago` : r.daysLeft === 0 ? 'Due today' : `Due in ${r.daysLeft}d`;
  return `${when}: ${CAUSE_LABEL[r.cause]} (${r.unitsNeeded} ${r.unitsNeeded === 1 ? 'unit' : 'units'})`;
}

/** Counts-only digest line (the queue refuses names, amounts and numbers of 6+ digits), or null when nothing is at risk. */
export function riskDigestLine(risks: readonly CommitmentRisk[]): string | null {
  if (risks.length === 0) return null;
  const by = new Map<RiskGroup, number>();
  for (const r of risks) by.set(r.group, (by.get(r.group) ?? 0) + 1);
  const parts = [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([g, n]) => `${GROUP_LABEL[g]} ${n}`);
  const past = risks.filter(r => r.overdue).length;
  const n = risks.length;
  return `ALERT ${n} ${n === 1 ? 'commitment' : 'commitments'} may miss the deadline (${parts.join(', ')})${past ? `, ${past} already past` : ''}. Open the group commitment pages.`;
}

/** Pushover lines, one per risk (at most `max`), then "and N more". */
export function riskPushLines(risks: readonly CommitmentRisk[], max = 5): string[] {
  const lines = risks.slice(0, max).map(r => `${GROUP_LABEL[r.group]} ${r.label.slice(0, 50)}: ${riskText(r).replace(/^Due in /, 'due in ')}`);
  if (risks.length > max) lines.push(`…and ${risks.length - max} more at-risk commitments`);
  return lines;
}
