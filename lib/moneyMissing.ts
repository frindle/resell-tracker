// Money missing: every amount somebody still owes the user, over the whole history, one list per user.
//
// Pure. lib/moneyMissingDb.ts loads the rows. The checks are the ones the app already has (lib/orderActions.ts candidates, the
// deposit shortfalls, delivery-vs-received, the bank audit, the BigSky and commitment counts, the tier check); this file puts them
// in one list with no age cut-off and no order counted twice. The daily digest stays the short to-do list it was.
//
// One order gives at most one item for what the group owes. A refund (the store owes it), portal cash back and a card reward are
// other people's money for the same order, so they are items of their own, but a returned or lost unit is only ever counted once.

import { DELIVERED_NOT_CREDITED_DAYS, SHORT_TOLERANCE, notWork, orderCandidates, type ActionOrder } from './orderActions.ts';
import { PROCESSED_STATUSES } from './paymentStatus.ts';
import { BG_DISPUTE_WINDOW_DAYS } from './timeSensitive.ts';
import { groupFor } from './deliveryVsReceived.ts';
import { la, shiftDay } from './laDay.ts';

export type MoneyReason = 'short_paid' | 'never_paid' | 'not_credited' | 'lost' | 'refund' | 'portal' | 'card_reward';
export const MONEY_REASONS: readonly MoneyReason[] = ['short_paid', 'never_paid', 'not_credited', 'lost', 'refund', 'portal', 'card_reward'];
export const REASON_LABEL: Record<MoneyReason, string> = {
  short_paid: 'Short paid',
  never_paid: 'Sold, never paid',
  not_credited: 'Delivered, not credited',
  lost: 'Lost, nothing received',
  refund: 'Refund not received',
  portal: 'Portal cash back not recorded',
  card_reward: 'Card reward short',
};

/**
 * With no due date on the order, a sale with no payment this long after it was ordered (or shipped, when known) is missing. The app's own figures
 * (lib/bgPriorityWatch.ts) put the slowest tenth of credits at 9 days after the order and a payout at 7 more, so 30 is well past.
 */
export const NEVER_PAID_DAYS = 30;
/** Portals confirm a purchase only after the store's return window; about three months is the usual wait. */
export const PORTAL_WAIT_DAYS = 90;
/** An open return with no refund after this long is chased (as lib/deadlineReminders.ts). */
export const REFUND_WAIT_DAYS = 14;
const DAY_MS = 86_400_000;
const cents = (n: number) => Math.round(n * 100);
const TOL = Math.round(SHORT_TOLERANCE * 100);
const age = (d: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - d.getTime()) / DAY_MS));

export type MoneyItem = {
  /** Names the money, not the reason of the day: an unpaid order keeps its key when it is marked lost. */
  key: string;
  reason: MoneyReason;
  orderId: number | null;
  /** Who owes it: the buying group, the store, the portal or the card. */
  group: string;
  /** null: the app has no expected amount for it. Counted, never summed as zero. */
  amountCents: number | null;
  since: string;
  ageDays: number;
  /** LA day a claim should be in by, when the app knows one. The BuyingGroup window is an estimate (lib/timeSensitive.ts). */
  deadline: string | null;
  detail: string;
};

export type MoneyReturn = { id: number; status: string; quantity: number; refundAmount: number | null; openedAt: Date; refundedAt?: Date | null; /** Marked refunded, the card's bank rows are imported, and no credit is linked. */ noBankCredit?: boolean };

export type MoneyOrder = ActionOrder & {
  paidBy: string | null;
  shippedAt?: Date | null;
  bgClaimId: string | null;
  returnedCost: number;
  /** Cost with shipping and insurance: what the card was charged. */
  spent: number;
  /** Units across the order's group lines; 1 when it has none. */
  units: number;
  hasBgLink?: boolean;
  returns: MoneyReturn[];
  /** Deposits (and accepted fees) the bank page linked to the order, cents; 0 when none. */
  depositedCents: number;
  /** Gift cards on the order. soldFor: what CardCenter pays; dueAt: its payment date. */
  giftCards: { submittedAt: Date | null; soldFor: number | null; dueAt: Date | null }[];
  portalCashback: number | null;
  /** Portal payments linked to the order in the bank page, cents. */
  portalPaidCents: number;
  /** A claim payment that may belong to this order waits for the user's yes. */
  claimSuggested?: boolean;
};

/** A cancelled order the bank shows as charged and not (fully) refunded. */
export type CancelledCharge = { orderId: number; platform: string; missingCents: number; lastChargeDay: Date; reviewed: boolean };
/** Units the group did not count, or a commitment paid below its tier. `unitsShort` is priced from the order; `amountCents` is given. */
export type GroupShort = { orderIds: number[]; key?: string; unitsShort?: number; amountCents?: number; detail: string; since: Date | null };
/** A card month (or an Amex offer) whose credits came in under what the orders earned. */
export type RewardShort = { key: string; orderId: number | null; card: string; /** null: a reward that fits no order's saved cash back. */ missingCents: number | null; since: Date; detail: string };

export type MoneyInput = {
  orders: MoneyOrder[];
  /** order id -> cents a deposit came in short (lib/books/bank/payouts.ts loadOpenOrderShortfalls). */
  shortfalls: ReadonlyMap<number, number>;
  cancelled: CancelledCharge[];
  groupShorts: GroupShort[];
  rewards: RewardShort[];
  now: Date;
};

const PERSON = 'Paid by a person';
const NO_GROUP = 'No group';
const dayOf = (d: Date) => la(d).day;

const liveReturns = (o: MoneyOrder) => o.returns.filter(r => r.status !== 'cancelled');
const returnedUnits = (o: MoneyOrder) => liveReturns(o).reduce((s, r) => s + r.quantity, 0);

/** What one return should bring back: the stated refund, else its share of what was spent. */
function refundCents(o: MoneyOrder, r: MoneyReturn): number {
  return cents(r.refundAmount ?? (o.spent * Math.min(r.quantity, o.units)) / Math.max(1, o.units));
}

/**
 * The payout still expected for the units that were not returned, cents; null when the app has no figure. Once the returns were
 * recalculated (returnedCost) the sale price is already the reduced one, so the smaller figure holds; before that, prorate.
 */
export function expectedCents(o: MoneyOrder): number | null {
  const pos = (n: number | null) => (n != null && n > 0 ? n : null);
  const exp = pos(o.bgExpectedPayout), sale = pos(o.salePrice);
  const base = exp ?? sale;
  if (base == null) return null;
  const back = returnedUnits(o);
  if (back === 0) return cents(base);
  if (o.returnedCost > 0) return cents(Math.min(base, sale ?? base));
  return cents((base * Math.max(0, o.units - back)) / Math.max(1, o.units));
}

function groupMoney(o: MoneyOrder, input: MoneyInput): MoneyItem | null {
  const { now } = input;
  if (notWork(o) || (o.bgClaimPaidAmount ?? 0) > 0) return null; // a claim payment settles the order (lib/paymentStatus.ts)
  if (returnedUnits(o) >= o.units) return null;                   // everything went back: the store owes it, not the group
  const shortCents = input.shortfalls.get(o.id) ?? 0;
  const cands = orderCandidates(o, shortCents, false, now, true);
  const depositShort = cands.some(c => c.code === 'deposit_short');
  if (o.salePriceSynced && !depositShort) return null;

  // Gift cards not sold yet are stock, not a debt: only the submitted ones count.
  const gc = o.giftCards, sold = gc.filter(c => c.submittedAt);
  let expected = expectedCents(o);
  // A preorder or late shipment reaches the group weeks after it was ordered.
  let start = o.shippedAt && o.shippedAt > o.orderDate ? o.shippedAt : o.orderDate;
  if (gc.length) {
    if (!sold.length || sold.some(c => c.dueAt && c.dueAt.getTime() > now.getTime())) return null;
    if (sold.length < gc.length) expected = sold.reduce((s, c) => s + cents(c.soldFor ?? 0), 0) || null;
    start = new Date(Math.max(...sold.map(c => c.submittedAt!.getTime())));
    if (expected == null && sold.length < gc.length) return null;
  }

  const paid = cents(o.bgPaidAmount ?? 0);
  const got = depositShort ? o.depositedCents : Math.max(paid, o.depositedCents);
  const due = o.overdueAt && !Number.isNaN(o.overdueAt.getTime()) ? o.overdueAt : null;
  const dueDay = due?.toISOString().slice(0, 10); // a due date is a calendar day at 00:00 UTC (as paymentStatus reads it)
  const pastDue = dueDay != null && dayOf(now) > dueDay;
  const missing = o.salePriceSynced ? shortCents : expected == null ? null : expected - got;
  if (missing != null && missing <= TOL) return null;
  const group = o.paidBy ? PERSON : o.buyerName ?? NO_GROUP;
  const item = (part: 'unpaid' | 'short', reason: MoneyReason, amountCents: number | null, since: Date, detail: string, deadline: string | null = null): MoneyItem =>
    ({ key: `order:${o.id}:${part}`, reason, orderId: o.id, group, amountCents, since: since.toISOString(), ageDays: age(since, now), deadline, detail });

  if (o.lost) {
    // The store may have made good, or be about to: that part is not owed twice.
    const back = liveReturns(o).reduce((s, r) => s + refundCents(o, r), 0);
    if (back >= cents(o.spent) - TOL && back > 0) return null;
    const left = missing == null ? null : missing - back;
    if (left != null && left <= TOL) return null;
    return item('unpaid', 'lost', left, o.orderDate, o.claimSuggested ? 'A claim payment that may be this one waits for your yes on the order.' : o.bgClaimId ? 'A claim is on file, no claim payment seen.' : 'No claim and no refund on file.');
  }

  if (got > 0) {
    // A part payment before its due date is on its way, not short (as lib/orderActions.ts).
    if (!depositShort && due && !pastDue) return null;
    if (gc.length && age(start, now) < NEVER_PAID_DAYS) return null;
    if (missing == null) return null;
    const isBg = groupFor({ buyerName: o.buyerName, hasBgLink: o.hasBgLink }) === 'BG' && !o.paidBy;
    const deadline = isBg && o.bgPaidAt ? shiftDay(dayOf(o.bgPaidAt), BG_DISPUTE_WINDOW_DAYS) : null;
    const what = depositShort ? (paid > o.depositedCents ? 'The deposit came in under what the group says it paid.' : 'The deposit came in short.')
      : (o.bgShortPaid ?? 0) > 0 ? 'The group finished paying, under the expected payout.' : 'Paid under the expected payout.';
    return item('short', 'short_paid', missing, o.bgPaidAt ?? o.orderDate, what, deadline);
  }

  const late = cands.find(c => c.code === 'delivered_not_credited');
  if (late) return item('unpaid', 'not_credited', missing, late.since, `The carrier delivered it ${age(late.since, now)} days ago; the group has not credited it.`);
  if (o.buyerId == null && !o.buyerName && !o.paidBy) return null; // no group picked: not sold yet
  if (due && !pastDue) return null;
  if (!pastDue && age(start, now) < NEVER_PAID_DAYS) return null;
  const credited = o.bgCredited || (!!o.bfmrStatus && PROCESSED_STATUSES.has(o.bfmrStatus.toLowerCase()));
  const d = o.delivery;
  const detail = o.paidBy ? 'No payment is recorded from the person who pays for it.'
    : gc.length ? 'The cards are submitted; no payment is recorded.'
    : credited ? 'The group has it; no payment is recorded.'
    : d?.state === 'delivered' && (d.daysSinceDelivered ?? 0) >= DELIVERED_NOT_CREDITED_DAYS ? 'Delivered; no payment is recorded.'
    : o.trackingNumbers?.trim() ? 'Shipped; no payment is recorded.' : 'No tracking number and no payment.';
  return item('unpaid', 'never_paid', missing, pastDue ? due! : start, pastDue ? `${detail} It was due ${dueDay}.` : detail);
}

function refundItems(o: MoneyOrder, now: Date): MoneyItem[] {
  if (o.ignoredByRule) return [];
  return liveReturns(o).flatMap(r => {
    const open = r.status === 'requested' || r.status === 'in_transit' || r.status === 'received';
    const waited = open && age(r.openedAt, now) >= REFUND_WAIT_DAYS;
    if (!waited && !(r.status === 'refunded' && r.noBankCredit)) return [];
    const since = open ? r.openedAt : r.refundedAt ?? r.openedAt;
    const c = refundCents(o, r);
    return [{ key: `refund:${r.id}`, reason: 'refund' as const, orderId: o.id, group: o.platform, amountCents: c > 0 ? c : null, since: since.toISOString(), ageDays: age(since, now), deadline: null,
      detail: open ? `Return of ${r.quantity} unit${r.quantity === 1 ? '' : 's'} opened, no refund yet.` : 'Marked refunded, but no bank credit is linked to it.' }];
  });
}

function portalItem(o: MoneyOrder, now: Date): MoneyItem | null {
  if (!((o.portalCashback ?? 0) > 0) || o.cancelled || o.ignoredByRule || age(o.orderDate, now) < PORTAL_WAIT_DAYS) return null;
  // Portals take cash back off returned goods.
  const back = Math.max(cents(o.returnedCost), liveReturns(o).reduce((s, r) => s + refundCents(o, r), 0));
  const kept = o.spent > 0 ? Math.max(0, 1 - back / cents(o.spent)) : 1;
  const missing = Math.round(cents(o.portalCashback!) * kept) - o.portalPaidCents;
  if (missing <= TOL) return null;
  return { key: `portal:${o.id}`, reason: 'portal', orderId: o.id, group: 'Shopping portal', amountCents: missing, since: o.orderDate.toISOString(), ageDays: age(o.orderDate, now), deadline: null,
    detail: `Expected on this ${o.platform} order; no portal payment is linked to it in the bank page.` };
}

/** The list, biggest amount first; amounts the app does not know come last. */
export function moneyMissing(input: MoneyInput): MoneyItem[] {
  const { now } = input;
  const byOrder = new Map(input.orders.map(o => [o.id, o]));
  const out: MoneyItem[] = [];
  const owed = new Map<number, MoneyItem>(); // order id -> what its group owes
  for (const o of input.orders) {
    const g = groupMoney(o, input);
    if (g) { out.push(g); owed.set(o.id, g); }
  }

  // Units a group did not count, and tiers paid low: only for orders that have no item yet, so nothing is counted twice.
  for (const s of input.groupShorts) {
    const os = s.orderIds.map(id => byOrder.get(id)).filter((o): o is MoneyOrder => !!o && !notWork(o) && !o.lost && (o.bgClaimPaidAmount ?? 0) <= 0);
    if (!os.length || os.some(o => owed.has(o.id))) continue;
    const units = os.reduce((n, o) => n + o.units, 0);
    const value = os.map(expectedCents);
    const total = value.some(v => v == null) ? null : value.reduce<number>((n, v) => n + v!, 0);
    const amountCents = s.amountCents ?? (total == null || !s.unitsShort ? null : Math.round((total * Math.min(s.unitsShort, units)) / Math.max(1, units)));
    if (amountCents != null && amountCents <= TOL) continue;
    const first = os[0], since = s.since ?? first.bgPaidAt ?? first.orderDate;
    const isBg = groupFor({ buyerName: first.buyerName, hasBgLink: first.hasBgLink }) === 'BG';
    const it: MoneyItem = { key: s.key ?? `order:${first.id}:${(first.bgPaidAmount ?? 0) > 0 ? 'short' : 'unpaid'}`, reason: 'short_paid', orderId: first.id, group: first.buyerName ?? NO_GROUP, amountCents,
      since: since.toISOString(), ageDays: age(since, now), deadline: isBg && s.since ? shiftDay(dayOf(s.since), BG_DISPUTE_WINDOW_DAYS) : null, detail: s.detail };
    out.push(it);
    for (const o of os) owed.set(o.id, it);
  }

  const cancelled = new Set(input.cancelled.map(c => c.orderId));
  for (const c of input.cancelled) {
    out.push({ key: `cancel:${c.orderId}`, reason: 'refund', orderId: c.orderId, group: c.platform, amountCents: c.missingCents, since: c.lastChargeDay.toISOString(), ageDays: age(c.lastChargeDay, now), deadline: null,
      detail: `Cancelled, but the charge was not refunded in full.${c.reviewed ? ' You marked it reviewed in Books.' : ''}` });
  }
  for (const o of input.orders) {
    if (!cancelled.has(o.id)) out.push(...refundItems(o, now)); // the cancelled charge already covers a return on it
    const p = portalItem(o, now);
    if (p) out.push(p);
  }
  for (const r of input.rewards) {
    if (r.missingCents != null && r.missingCents <= 100) continue; // rounding across an order's shipments
    out.push({ key: r.key, reason: 'card_reward', orderId: r.orderId, group: r.card, amountCents: r.missingCents, since: r.since.toISOString(), ageDays: age(r.since, now), deadline: null, detail: r.detail });
  }
  const seen = new Set<string>();
  return out.filter(i => !seen.has(i.key) && !!seen.add(i.key))
    .sort((a, b) => (b.amountCents ?? -1) - (a.amountCents ?? -1) || b.ageDays - a.ageDays || a.key.localeCompare(b.key));
}

// ---- what the user closed ----

export type Closure = { itemKey: string; closedAs: string | null; closedAmountCents: number | null };

/**
 * Whether a closed row still covers the item as it is now. Closing an order's money covers what was missing then: when more is
 * missing later (a payment taken back), the item opens again. The two keys of one order (unpaid, short) cover each other.
 */
export function closureFor(item: MoneyItem, closures: ReadonlyMap<string, Closure>): Closure | null {
  const m = /^(order:\d+):(unpaid|short)$/.exec(item.key);
  const keys = m ? [item.key, `${m[1]}:${m[2] === 'short' ? 'unpaid' : 'short'}`] : [item.key];
  for (const k of keys) {
    const c = closures.get(k);
    if (!c?.closedAs) continue;
    if (item.amountCents == null || c.closedAmountCents == null || item.amountCents <= c.closedAmountCents + TOL) return c;
  }
  return null;
}

// ---- totals ----

export type MoneyCell = { count: number; cents: number; unknown: number };
export type MoneyReport = {
  total: MoneyCell;
  byReason: { reason: MoneyReason; label: string; total: MoneyCell; groups: { group: string; cell: MoneyCell }[] }[];
  oldestDays: number;
  /** Distinct orders behind the items. */
  orders: number;
};

const cell = (): MoneyCell => ({ count: 0, cents: 0, unknown: 0 });
function addTo(c: MoneyCell, i: MoneyItem) { c.count++; if (i.amountCents == null) c.unknown++; else c.cents += i.amountCents; }

/** Outstanding by reason, then by who owes it. */
export function moneyReport(items: readonly MoneyItem[]): MoneyReport {
  const total = cell();
  const byReason: MoneyReport['byReason'] = [];
  for (const reason of MONEY_REASONS) {
    const mine = items.filter(i => i.reason === reason);
    if (!mine.length) continue;
    const t = cell(), groups = new Map<string, MoneyCell>();
    for (const i of mine) { addTo(t, i); addTo(total, i); addTo(groups.get(i.group) ?? groups.set(i.group, cell()).get(i.group)!, i); }
    byReason.push({ reason, label: REASON_LABEL[reason], total: t, groups: [...groups].map(([group, c]) => ({ group, cell: c })).sort((a, b) => b.cell.cents - a.cell.cents || b.cell.count - a.cell.count || a.group.localeCompare(b.group)) });
  }
  return { total, byReason, oldestDays: items.reduce((n, i) => Math.max(n, i.ageDays), 0), orders: new Set(items.map(i => i.orderId).filter(x => x != null)).size };
}

export const usd = (c: number) => (c / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
