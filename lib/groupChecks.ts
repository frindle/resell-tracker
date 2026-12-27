// Cross-checks of what the groups' APIs say against what the tracker holds, as "Needs a look" findings (the same Finding the
// bank-link audit returns, dismissed the same way). Pure over loaded rows; the loader is lib/books/bank/groupChecksLoad.ts.
// Everything here reads data the group syncs already stored (raw JSON and columns), so a finding exists as soon as a sync
// has written the figures, with no page open and no extra call to a group. Report only: nothing here changes an order.
import { fingerprintHolds, type Finding, type AuditAction, type Severity } from './books/bank/audit.ts';
import type { PaidMismatch } from './books/bank/paidCheck.ts';
import { creditOnTracked } from './bgPoolCredit.ts';

/** The kind every finding here carries (the bank audit's own kinds are a closed union; the UI and counts only read `severity`). */
export const GROUP_KIND = 'group_check' as unknown as Finding['kind'];

export type CheckOrder = {
  id: number; cancelled: boolean; locked: boolean;
  /** The order is marked paid (salePriceSynced). */
  paid: boolean;
  trackingSubmittedToBg: boolean;
  hasTracking: boolean;
  /** Any OrderReturn row. */
  hasReturn: boolean;
  /** What BG paid / expected for the order (bgPaidAmount, bgExpectedPayout): paid in full is a resolved shortfall. */
  bgPaidAmount?: number | null;
  bgExpectedPayout?: number | null;
};

/** The group payment for this order is recorded in full. */
const paidInFull = (o: CheckOrder) => (o.bgExpectedPayout ?? 0) > 0 && (o.bgPaidAmount ?? 0) >= (o.bgExpectedPayout ?? 0);

export type CheckBfmr = {
  id: number; status: string; qty: number;
  /** The stored /my-tracker record. */
  raw: Record<string, unknown> | null;
  /** Units of this reservation we submitted tracking for (BfmrSubmittedShipment). */
  submittedQty: number;
  /** BFMR's deal id and retail price for the line, see isFeeLine. Omitted: unknown, treated as a unit. */
  dealId?: string | null; retailPrice?: number | null;
  /** Units of this reservation recorded as returned (OrderReturn quantity on its links). */
  returnedQty?: number;
  links: { orderId: number; quantity: number }[];
};

export type CheckCommitment = {
  id: number; commitmentId: string; /** BG's deal id: BG credits a deal's shipped units to its oldest open commitment. Omitted: the commitment is its own deal. */ dealId?: string; dealTitle: string; count: number; fulfilled: number; status: string;
  expiryDay: Date | null;
  raw: Record<string, unknown> | null;
  links: { orderId: number; quantity: number }[];
};

export type GroupChecksInput = {
  orders: CheckOrder[];
  bfmr: CheckBfmr[];
  commitments: CheckCommitment[];
  paid: PaidMismatch[];
  /** The paid check errored while loading: `paid` is empty because nothing was judged, not because nothing is wrong. */
  paidFailed?: boolean;
  now: Date;
};

const DAY_MS = 86_400_000;
export const TRACKING_NEAR_MS = 2 * DAY_MS;
const money = (cents: number) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toFixed(2)}`;
const num = (v: unknown): number | null => { const n = typeof v === 'number' ? v : parseFloat(String(v ?? '')); return Number.isFinite(n) ? n : null; };
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

const DISMISS = (key: string): AuditAction => ({ label: 'Mark reviewed', dismiss: true, steps: [{ method: 'POST', url: '/api/books/bank/audit/dismiss', body: { key } }] });

const keyOf = (code: string, ref: string) => `${GROUP_KIND}:${code}:${ref}`;

/**
 * One rule for every code. The key names the check and what it is about (code + ref), never the orders, which change as they get
 * paid. The fingerprint is `w2:<severity rank>:<name>=<n>,...`: each `worse` component is a per-code number that only rises when
 * that part of the problem grows (units short, units on unpaid orders, items not sent, deadline passed). A finding is pushed again,
 * or returns after a dismissal, when its severity rises or ANY component rises above what was recorded, each compared on its own;
 * progress (orders paid, units counted) changes none of them, and a part getting better never hides another part getting worse.
 */
function make(code: string, ref: string, severity: Severity, orderIds: number[], reason: string, worse: Record<string, number>): Finding {
  const ids = [...new Set(orderIds)].sort((a, b) => a - b);
  const key = keyOf(code, ref);
  const parts = Object.keys(worse).sort().map(k => `${k}=${Math.max(0, Math.round(worse[k]))}`).join(',');
  return {
    kind: GROUP_KIND, code, severity, key,
    fingerprint: `w2:${severity === 'problem' ? 1 : 0}:${parts}`,
    txnIds: [], orderIds: ids, returnIds: [], accountIds: [], reason, actions: [DISMISS(key)],
  };
}

// ---- 1. what the tracker holds as paid against what the groups' payments name ----

export function paidFindings(paid: readonly PaidMismatch[]): Finding[] {
  return paid.map(m => {
    const days = [...new Set(m.payments.map(p => p.paidDay))].join(', ');
    const t = m.trackerCents == null ? 'the tracker has it unpaid' : `the tracker has ${money(m.trackerCents)} paid`;
    // The kind of mismatch is part of the key: unpaid, understated and overstated are different problems, so a change of kind is new.
    const kind = m.trackerCents == null ? 'unpaid' : m.trackerCents < m.groupCents ? 'under' : 'over';
    return make('paid_mismatch', `p${m.orderId}:${kind}`, 'problem', [m.orderId],
      `Paid amount differs: ${t}, the group payments name ${money(m.groupCents)} (${m.diffCents >= 0 ? '+' : ''}${money(m.diffCents)}), paid ${days}.`,
      { diff: Math.abs(m.diffCents) });
  });
}

// ---- 2. BFMR: units received (and rejected) against units we shipped ----

/** A raw `issue_with_item.rejected_items`: a list, or a count. */
export function rejectedCount(raw: Record<string, unknown> | null): number {
  const issue = raw?.issue_with_item;
  if (!issue || typeof issue !== 'object') return 0;
  const r = (issue as Record<string, unknown>).rejected_items;
  if (Array.isArray(r)) return r.length;
  const n = num(r);
  return n != null && n > 0 ? Math.floor(n) : 0;
}

/** Status of a processed or paid reservation: the group has finished counting the units. */
const FINISHED = new Set(['processed', 'paid', 'payment_sent', 'complete', 'completed']);

/** A fee or bonus line (insurance, cash bonus) has no deal and no retail price. It can carry a payout, but it is not a shipped unit. */
export const isFeeLine = (r: { dealId?: string | null; retailPrice?: number | null }) => !r.dealId && !((r.retailPrice ?? 0) > 0);

/** An order's BFMR links that are its units: not fee lines, nor a reservation BFMR dropped while another one took its place. */
export function unitLinks<L extends { reservation: { status: string; dealId: string | null; retailPrice: number | null } }>(links: L[]): L[] {
  const real = links.filter(l => !isFeeLine(l.reservation));
  const live = real.filter(l => !['cancelled', 'closed', 'set_aside'].includes(l.reservation.status.toLowerCase()));
  return live.length ? live : real;
}

export function receivedFindings(input: GroupChecksInput): Finding[] {
  const order = new Map(input.orders.map(o => [o.id, o]));
  const out: Finding[] = [];
  for (const r of input.bfmr) {
    const status = r.status.toLowerCase();
    if (status === 'cancelled' || status === 'returned' || status === 'set_aside' || status === 'closed') continue;
    if (r.dealId !== undefined && isFeeLine(r)) continue;
    const live = r.links.filter(l => { const o = order.get(l.orderId); return o != null && !o.cancelled; });
    if (live.length === 0) continue;
    const orderIds = live.map(l => l.orderId);
    const linked = live.reduce((n, l) => n + l.quantity, 0);
    // Units we got back (a recorded return) are no longer BFMR's to count.
    const shipped = Math.max(0, Math.min(r.submittedQty > 0 ? r.submittedQty : linked, r.qty > 0 ? r.qty : Infinity) - (r.returnedQty ?? 0));
    const received = num(r.raw?.qty_received);
    const rejected = rejectedCount(r.raw);
    const parts: string[] = [];
    let severity: Severity = 'check';
    let shortage = 0;
    if (received != null && FINISHED.has(status) && received < shipped) {
      parts.push(`BFMR counted ${received} of ${shipped} shipped (we linked ${linked})`);
      severity = 'problem';
      shortage = shipped - received;
    }
    // A return already open on every order is the person's handling of it.
    if (rejected > 0 && !live.every(l => order.get(l.orderId)?.hasReturn)) {
      parts.push(`${plural(rejected, 'item')} rejected`);
      severity = 'problem';
    }
    if (!parts.length) continue;
    out.push(make('bfmr_received', `r${r.id}`, severity, orderIds, `BFMR ${status}: ${parts.join('; ')}.`, { short: shortage, rejected }));
  }
  return out;
}

// ---- 3. BuyingGroup: fulfilled / count / status against the units we linked ----

const OPEN_STATUSES = new Set(['ACTIVE', 'PARTIALLY FULFILLED']);

export function commitmentFindings(input: GroupChecksInput): Finding[] {
  const order = new Map(input.orders.map(o => [o.id, o]));
  const out: Finding[] = [];
  // BG credits a deal's shipped units to that deal's oldest open commitment, not the one we linked, so the shortfall is judged per deal.
  const deals = new Map<string, CheckCommitment[]>();
  for (const c of input.commitments) { const k = c.dealId ? `d:${c.dealId}` : `c:${c.id}`; (deals.get(k) ?? deals.set(k, []).get(k)!).push(c); }
  for (const g of deals.values()) {
    g.sort((a, b) => a.id - b.id);
    const liveOf = (c: CheckCommitment) => c.links.filter(l => { const o = order.get(l.orderId); return o != null && !o.cancelled; });
    const withLinks = g.filter(c => liveOf(c).length > 0);
    if (withLinks.length === 0) continue;
    const rep = withLinks[0];
    const live = withLinks.flatMap(liveOf);
    const orderIds = live.map(l => l.orderId);
    const linked = live.reduce((n, l) => n + l.quantity, 0);
    // Units on an order whose group payment is recorded in full are settled: they cannot be short.
    const shippedOf = (c: CheckCommitment) => Math.min(count(c), liveOf(c).filter(l => { const o = order.get(l.orderId)!; return (o.hasTracking || o.trackingSubmittedToBg) && !paidInFull(o); }).reduce((n, l) => n + l.quantity, 0));
    const shipped = g.reduce((n, c) => n + shippedOf(c), 0);
    // Units on paid-in-full orders are off the shipped side; BG's credit for them comes off the fulfilled side too, or it hides a real loss.
    const settled = g.reduce((n, c) => n + liveOf(c).filter(l => { const o = order.get(l.orderId)!; return (o.hasTracking || o.trackingSubmittedToBg) && paidInFull(o); }).reduce((m, l) => m + l.quantity, 0), 0);
    const trackedUnits = live.filter(l => { const o = order.get(l.orderId)!; return o.hasTracking || o.trackingSubmittedToBg; }).reduce((n, l) => n + l.quantity, 0);
    const fulfilled = Math.max(0, creditOnTracked(g.reduce((n, c) => n + c.fulfilled, 0), trackedUnits) - settled);
    const total = g.reduce((n, c) => n + c.count, 0);
    const unpaid = live.filter(l => { const o = order.get(l.orderId)!; return !o.paid && !paidInFull(o); });
    const unpaidUnits = unpaid.reduce((n, l) => n + l.quantity, 0);
    const statusOf = (c: CheckCommitment) => c.status.toUpperCase();
    const where = `${rep.commitmentId} ${statusOf(rep).toLowerCase()}${g.length > 1 ? ` (+${g.length - 1} on the same deal)` : ''}`;
    const short = shipped - fulfilled;
    const open = g.filter(c => OPEN_STATUSES.has(statusOf(c)));
    if (open.length === 0) {
      // The group is done with it. Units it did not count are units nobody will pay for.
      if (short > 0 && unpaid.length > 0) {
        out.push(make('commitment_short', `c${rep.id}`, 'problem', unpaid.map(l => l.orderId),
          `BuyingGroup ${where}: it counts ${fulfilled} of ${total} fulfilled, we shipped ${shipped} (linked ${linked}); ${plural(unpaidUnits, 'unit')} on unpaid orders.`,
          { short }));
      } else if (short > 0) {
        out.push(make('commitment_short', `c${rep.id}`, 'check', orderIds,
          `BuyingGroup ${where}: it counts ${fulfilled} of ${total} fulfilled, we shipped ${shipped} (linked ${linked}).`,
          { short }));
      } else {
        for (const c of withLinks) {
          const status = statusOf(c);
          const cUnpaid = liveOf(c).filter(l => { const o = order.get(l.orderId)!; return !o.paid && !paidInFull(o); });
          // Every unit we shipped is counted: what is left is BG's normal payment wait, unless BG voided or cancelled the commitment.
          const counted = fulfilled >= shipped && !/^(VOIDED|CANCEL)/.test(status);
          if (cUnpaid.length > 0 && status !== 'FULFILLED' && !(shipped > 0 && counted)) {
            out.push(make('commitment_closed_unpaid', `c${c.id}`, 'problem', cUnpaid.map(l => l.orderId),
              `BuyingGroup ${c.commitmentId} ${status.toLowerCase()} with ${plural(cUnpaid.reduce((n, l) => n + l.quantity, 0), 'unit')} still on unpaid orders (it counts ${fulfilled} of ${total} fulfilled).`,
              { unpaidUnits: cUnpaid.reduce((n, l) => n + l.quantity, 0) }));
          }
        }
      }
      continue;
    }
    // Still open: units short only matter once every open commitment is past its day.
    const pastDay = open.every(c => c.expiryDay != null && input.now.getTime() > c.expiryDay.getTime() + 3 * DAY_MS);
    if (pastDay && short > 0) {
      out.push(make('commitment_short', `c${rep.id}`, 'check', orderIds,
        `BuyingGroup ${where}, past its expiry day: it counts ${fulfilled} of ${total} fulfilled, we shipped ${shipped} (linked ${linked}).`,
        { short }));
    }
  }
  return out;
}
const count = (c: CheckCommitment) => (c.count > 0 ? c.count : Infinity);

// ---- 4. BuyingGroup: tracking has to be linked before its deadline ----

/** BG's "MM-DD-YYYY, HH:MM:SS" (Pacific, read as UTC: within a few hours is near enough for a 2 day warning). */
export function parseBgStamp(s: unknown): Date | null {
  const m = String(s ?? '').match(/^(\d{2})-(\d{2})-(\d{4})(?:,?\s+(\d{2}):(\d{2}):(\d{2}))?$/);
  if (!m) return null;
  const d = new Date(`${m[3]}-${m[1]}-${m[2]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** tracking_link_state values that say there is nothing left to do (only NOT_REQUIRED and EXPIRED are documented; the rest is a guess, and is also covered by our own tracking flag). */
const LINK_DONE = /^(NOT_REQUIRED|LINKED|COMPLETE|COMPLETED|DONE|SUBMITTED)$/;

/** Nothing of ours is left for BG to count: our linked units are all fulfilled, or sit on orders marked paid or paid in full. */
function nothingOfOursOwed(c: CheckCommitment, order: Map<number, CheckOrder>): boolean {
  const live = c.links.filter(l => { const o = order.get(l.orderId); return o != null && !o.cancelled; });
  const owed = live.filter(l => { const o = order.get(l.orderId)!; return !o.paid && !paidInFull(o); }).reduce((n, l) => n + l.quantity, 0);
  return owed === 0 || c.fulfilled >= live.reduce((n, l) => n + l.quantity, 0);
}

export function trackingFindings(input: GroupChecksInput): Finding[] {
  const order = new Map(input.orders.map(o => [o.id, o]));
  const out: Finding[] = [];
  for (const c of input.commitments) {
    if (c.raw?.tracking_linked_required !== true) continue;
    const status = c.status.toUpperCase();
    if (!OPEN_STATUSES.has(status) || c.fulfilled >= c.count || nothingOfOursOwed(c, order)) continue;
    const state = String(c.raw.tracking_link_state ?? '').toUpperCase();
    if (LINK_DONE.test(state)) continue;
    const expiry = parseBgStamp(c.raw.tracking_link_expiry_date);
    const live = c.links.filter(l => { const o = order.get(l.orderId); return o != null && !o.cancelled; });
    const notSent = live.filter(l => { const o = order.get(l.orderId)!; return o.hasTracking && !o.trackingSubmittedToBg; });
    const msLeft = expiry ? expiry.getTime() - input.now.getTime() : null;
    const near = msLeft != null && msLeft <= TRACKING_NEAR_MS;
    // Not expired, not near, and nothing of ours is waiting to be submitted: BG may simply be waiting on units we have not shipped.
    if (state !== 'EXPIRED' && !near && notSent.length === 0) continue;
    const when = expiry ? `, deadline ${expiry.toISOString().slice(0, 16).replace('T', ' ')}${msLeft! < 0 ? ' (passed)' : ''}` : '';
    const mine = notSent.length ? `; ${plural(notSent.length, 'linked order')} with tracking not submitted to BG` : '';
    out.push(make('tracking_link', `c${c.id}`, state === 'EXPIRED' || near ? 'problem' : 'check', live.map(l => l.orderId),
      `BuyingGroup ${c.commitmentId} needs tracking linked: state ${state || 'unknown'}${when}; it counts ${c.fulfilled} of ${c.count} fulfilled${mine}.`,
      { notSent: notSent.length, passed: msLeft != null && msLeft < 0 ? 1 : 0 }));
  }
  return out;
}

/**
 * The tracking_link keys that stay armed: a commitment that is open, needs tracking linked and is not done. While it is, a finding
 * that goes away (the order got submitted) is progress, not a resolution, so its told and dismissed entries are kept: the next order
 * not sent on the same commitment is the same problem and does not push again. They are forgotten only once the commitment itself is
 * closed, fulfilled, linked or no longer asks for tracking.
 */
export function trackingHeld(input: GroupChecksInput): Set<string> {
  const held = new Set<string>();
  const order = new Map(input.orders.map(o => [o.id, o]));
  for (const c of input.commitments) {
    if (c.raw?.tracking_linked_required !== true) continue;
    if (!OPEN_STATUSES.has(c.status.toUpperCase()) || c.fulfilled >= c.count || nothingOfOursOwed(c, order)) continue;
    if (LINK_DONE.test(String(c.raw.tracking_link_state ?? '').toUpperCase())) continue;
    held.add(keyOf('tracking_link', `c${c.id}`));
  }
  return held;
}

// ---- 5. BFMR says cancelled / returned / set aside, the order does not ----

export function statusFindings(input: GroupChecksInput): Finding[] {
  const order = new Map(input.orders.map(o => [o.id, o]));
  const byOrder = new Map<number, CheckBfmr[]>();
  for (const r of input.bfmr) for (const l of r.links) (byOrder.get(l.orderId) ?? byOrder.set(l.orderId, []).get(l.orderId)!).push(r);
  const out: Finding[] = [];
  for (const [orderId, rs] of byOrder) {
    const o = order.get(orderId);
    if (!o || o.cancelled) continue;
    const st = (r: CheckBfmr) => r.status.toLowerCase();
    // Cancelled on BFMR only means the order is cancelled when no other line of it is still live.
    const cancelled = rs.filter(r => st(r) === 'cancelled');
    if (cancelled.length === rs.length && !input.commitments.some(c => c.links.some(l => l.orderId === orderId))) {
      out.push(make('bfmr_cancelled', `o${orderId}`, 'check', [orderId],
        `BFMR cancelled ${plural(cancelled.length, 'reservation')} (${cancelled.reduce((n, r) => n + r.qty, 0)} units) on this order, but the order is not marked cancelled.`,
        { units: cancelled.reduce((n, r) => n + r.qty, 0) }));
    }
    const away = rs.filter(r => st(r) === 'returned' || st(r) === 'set_aside');
    // Paid in full by the group: the returned reservation was given back unused, not a unit that came back to us.
    if (away.length && !o.hasReturn && !paidInFull(o)) {
      const what = [...new Set(away.map(st))].join(' / ').replace('_', ' ');
      out.push(make('bfmr_returned', `o${orderId}`, 'check', [orderId],
        `BFMR has ${plural(away.length, 'reservation')} ${what} (${away.reduce((n, r) => n + r.qty, 0)} units) on this order, but the order has no return recorded.`,
        { units: away.reduce((n, r) => n + r.qty, 0) }));
    }
  }
  return out;
}

/** Every finding, problems first. */
export function groupFindings(input: GroupChecksInput): Finding[] {
  const all = [...paidFindings(input.paid), ...receivedFindings(input), ...commitmentFindings(input), ...trackingFindings(input), ...statusFindings(input)];
  const seen = new Set<string>();
  return all.filter(f => !seen.has(f.key) && !!seen.add(f.key)).sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'problem' ? -1 : 1) || a.key.localeCompare(b.key));
}

// ---- the note sent when a sync turns one up ----

const MAX_LISTED = 5;

/** Split a told entry `key@fingerprint` (keys hold no '@'); an entry in any older form just never matches. */
const splitTold = (e: string): [string, string] | null => { const i = e.lastIndexOf('@'); return i > 0 ? [e.slice(0, i), e.slice(i + 1)] : null; };

/** One note for the findings not told before (told again only when worse), and the entries to remember. */
export function planGroupPush(findings: readonly Finding[], told: ReadonlySet<string>): { text: string | null; keys: string[] } {
  const recorded = new Map<string, string[]>();
  for (const e of told) { const p = splitTold(e); if (p) recorded.set(p[0], [...(recorded.get(p[0]) ?? []), p[1]]); }
  const fresh = findings.filter(f => !(recorded.get(f.key) ?? []).some(fp => fingerprintHolds(fp, f.fingerprint)));
  if (!fresh.length) return { text: null, keys: [] };
  const lines = fresh.slice(0, MAX_LISTED).map(f => `${f.orderIds.slice(0, 3).map(i => `#${i}`).join(', ')}: ${f.reason}`);
  if (fresh.length > MAX_LISTED) lines.push(`and ${fresh.length - MAX_LISTED} more`);
  const head = fresh.length === 1 ? '1 group check needs a look' : `${fresh.length} group checks need a look`;
  return { text: `${head}\n${lines.join('\n')}`, keys: fresh.map(f => `${f.key}@${f.fingerprint}`) };
}

/** The told list after a push: a key keeps only its latest entry (what was last told), so a rise is judged against that. */
export function mergeTold(told: readonly string[], added: readonly string[]): string[] {
  const addedKeys = new Set(added.map(e => splitTold(e)?.[0]));
  return [...told.filter(e => !addedKeys.has(splitTold(e)?.[0])), ...added];
}

/** The key part of a told entry (`key@fingerprint`); null for an entry in any other form. */
export const toldKey = (e: string): string | null => splitTold(e)?.[0] ?? null;

/**
 * Of the keys remembered as told or dismissed, the ones a run may forget: a group-check key (others belong to the bank audit and are
 * never touched) whose finding is absent from this run's findings AND whose scope this run judged. Forgetting means a later
 * recurrence is new: pushed once and shown on the page. Every check except paid-vs-unpaid runs over everything each time. The paid
 * check is judged by a 'bfmr' run only for orders in its item set, and only for keys it told itself (it sees BFMR's payments only, so
 * a mismatch it never told may be another group's); the 'none' runs do not judge it at all, and the page ('all') never forgets.
 */
export function forgettable(known: Iterable<string>, present: ReadonlySet<string>, run: { paidScope: 'all' | 'bfmr' | 'none'; trackerOrderIds?: ReadonlySet<number>; told: ReadonlySet<string> }): string[] {
  const out: string[] = [];
  for (const key of new Set(known)) {
    const m = new RegExp(`^${GROUP_KIND as string}:([a-z_]+):(.*)$`).exec(key);
    if (!m || present.has(key)) continue;
    if (m[1] === 'paid_mismatch') {
      if (run.paidScope !== 'bfmr' || !run.told.has(key)) continue;
      const id = /^p(\d+)(?::|$)/.exec(m[2]);
      if (!id || !run.trackerOrderIds?.has(Number(id[1]))) continue;
    }
    out.push(key);
  }
  return out;
}
