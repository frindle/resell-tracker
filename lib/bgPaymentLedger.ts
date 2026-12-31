// Exact BuyingGroup payment -> receipts mapping. Pure (no imports), unit tested.
//
// BG auto-requests a payment whenever there is an unrequested balance, and each request sweeps the whole of it. So a payment is
// exactly the receipt credits (the Activity page's "Receipt" rows) booked after the previous payment was requested, up to its own
// request time. A receipt's activity amount is its total plus the 5 cent tracking reward. Nothing here guesses: a payment whose
// credits do not add up to the cent, and have no single exact subset either, is left unassigned and reported.

import { attributeReceipts, type AttributionOrder } from './bgReceiptAttribution.ts';
import { dayOf } from './groupPaymentDay.ts';
import type { MoneyItem } from './moneyMissing.ts';

export type BGActivity = {
  type?: string;
  reference_id?: string;
  amount?: string | number;
  /** BG's new name for `amount` (seen 2026-12-30). */
  balance_delta?: string | number | null;
  balance?: string | number;
  credit?: string | number;
  details?: string;
  created_dt?: string;
  [key: string]: unknown;
};

/** A receipt credit on the activity feed: receipt id (as BG names it), cents (receipt total + 5 cents), and when it was credited (ms). */
export type ReceiptCredit = { receiptId: string; cents: number; at: number };
/** A payment as BG lists it: id, cents, and when it was requested (ms). */
export type LedgerPaymentIn = { id: string; cents: number; at: number };

export type PaymentLedger = {
  /** payment id -> the receipt ids it covers (exact). */
  byPayment: Map<string, string[]>;
  /** payment id -> receipt id -> the cents that payment's own credit rows give it. A receipt can be credited in two payments (its total, then
   * a late 5 cent tracking bonus), so one map per payment, never one for the whole feed. */
  creditsByPayment: Map<string, Map<string, number>>;
  /** Payments with no exact answer, with the receipts credited in their request window (a conservative stand-in, not an answer). */
  unassignedPayments: { id: string; cents: number; windowReceipts: string[] }[];
  /** Receipt credits no payment covers. */
  unassignedReceipts: string[];
  /** Unassigned receipt credits booked after the last payment was requested: the unrequested balance. */
  afterLastPayment: string[];
};

/** "R-123" and "123" name the same receipt. */
export function bgRefKey(id: unknown): string {
  return String(id ?? '').trim().replace(/^[A-Za-z]-/, '');
}

/** BG timestamp ("MM-DD-YYYY HH:MM:SS", "MM/DD/YYYY ...", or ISO) as ms; null when unreadable. Read as UTC when no zone is given, consistently for every row. */
export function bgTime(v: unknown): number | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const us = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (us) return Date.UTC(+us[3], +us[1] - 1, +us[2], +(us[4] ?? 0), +(us[5] ?? 0), +(us[6] ?? 0));
  const iso = /^\d{4}-\d{2}-\d{2}/.test(s) && !/(Z|[+-]\d{2}:?\d{2})$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

export function toCents(v: unknown): number | null {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[$,]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

const centsOfRow = (r: BGActivity) => toCents(r.amount ?? r.balance_delta);

/** The receipt credits among activity rows: type Receipt (or a "R-" reference) with a readable time and an amount that is not 0. BG points are no money. */
export function receiptCreditsOf(rows: BGActivity[]): ReceiptCredit[] {
  const out: ReceiptCredit[] = [];
  for (const r of rows) {
    const ref = String(r.reference_id ?? '');
    const isReceipt = /^receipt$/i.test(String(r.type ?? '').trim()) || (/^R-/i.test(ref) && !/^(payment|bg_points)$/i.test(String(r.type ?? '')));
    if (!isReceipt || !ref) continue;
    const cents = centsOfRow(r), at = bgTime(r.created_dt);
    if (!cents || at == null) continue;
    out.push({ receiptId: bgRefKey(ref), cents, at });
  }
  return out;
}

/**
 * The pre-scan bonus BG paid in a payment: for each receipt it covers, the activity credit above the receipt's own total (1-10
 * cents). A credit of 10 cents or less counts whole: a bonus-only credit (a receipt not on the list, or one whose own money came in
 * another payment). Anything else adds 0.
 */
export function paymentBonusCents(receiptIds: string[], receiptByKey: Map<string, unknown>, creditCents: Map<string, number>): number {
  let sum = 0;
  for (const rid of receiptIds) {
    const credit = creditCents.get(rid);
    if (credit == null) continue;
    const r = receiptByKey.get(rid) as { total?: unknown } | undefined;
    const extra = credit - (r && credit > 10 ? Math.round((parseFloat(String(r.total ?? 0)) || 0) * 100) : 0);
    if (extra >= 1 && extra <= 10) sum += extra;
  }
  return sum;
}

const SUBSET_CANDIDATES = 40;
const MAX_SUBSET_MEMO = 1_000_000;

/**
 * The one subset of `vals` (positive cents) summing to `target`; null when none or more than one.
 * With 40 candidates and a large target the memo can grow without bound, so past `maxMemo` entries we give up: null
 * (no unique subset), which leaves the payment unassigned, the conservative answer.
 */
export function uniqueSubset(vals: number[], target: number, maxMemo = MAX_SUBSET_MEMO): number[] | null {
  const memo = new Map<string, number>();
  let tooBig = false;
  const ways = (i: number, rem: number): number => { // number of subsets of vals[i..] summing to rem, capped at 2
    if (rem === 0) return 1; // (a zero remainder ends the walk; positive-only values mean no later item can be added)
    if (i >= vals.length || rem < 0 || tooBig) return 0;
    const key = `${i}:${rem}`;
    const hit = memo.get(key);
    if (hit != null) return hit;
    if (memo.size >= maxMemo) { tooBig = true; return 0; }
    const w = Math.min(2, ways(i + 1, rem - vals[i]) + ways(i + 1, rem));
    memo.set(key, w);
    return w;
  };
  if (ways(0, target) !== 1 || tooBig) return null;
  const idx: number[] = [];
  let rem = target;
  for (let i = 0; i < vals.length && rem > 0; i++) {
    if (rem - vals[i] >= 0 && ways(i + 1, rem - vals[i]) > 0) { idx.push(i); rem -= vals[i]; }
  }
  return rem === 0 && !tooBig ? idx : null;
}

export function buildPaymentLedger(credits: ReceiptCredit[], payments: LedgerPaymentIn[]): PaymentLedger {
  const pays = [...payments].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const assigned = new Set<number>(); // indexes into credits
  const byPayment = new Map<string, string[]>();
  const creditsByPayment = new Map<string, Map<string, number>>();
  const unassignedPayments: PaymentLedger['unassignedPayments'] = [];
  let prevAt = -Infinity;
  for (const p of pays) {
    const window = credits.map((c, i) => ({ c, i })).filter(x => !assigned.has(x.i) && x.c.at > prevAt && x.c.at <= p.at);
    let pick: number[] | null = window.length > 0 && window.reduce((a, x) => a + x.c.cents, 0) === p.cents ? window.map(x => x.i) : null;
    if (!pick && p.cents > 0) {
      const pool = credits.map((c, i) => ({ c, i })).filter(x => !assigned.has(x.i) && x.c.at <= p.at && x.c.cents > 0)
        .sort((a, b) => b.c.at - a.c.at || a.i - b.i).slice(0, SUBSET_CANDIDATES);
      const hit = uniqueSubset(pool.map(x => x.c.cents), p.cents);
      if (hit) pick = hit.map(k => pool[k].i);
    }
    if (pick && pick.length > 0) {
      for (const i of pick) assigned.add(i);
      // A receipt can have several credit rows in one payment (one per unit): list it once, its cents are summed in `own`.
      byPayment.set(p.id, [...new Set(pick.map(i => credits[i].receiptId))]);
      const own = new Map<string, number>();
      for (const i of pick) own.set(credits[i].receiptId, (own.get(credits[i].receiptId) ?? 0) + credits[i].cents);
      creditsByPayment.set(p.id, own);
    } else {
      unassignedPayments.push({ id: p.id, cents: p.cents, windowReceipts: window.map(x => x.c.receiptId) });
    }
    prevAt = p.at;
  }
  const left = credits.filter((_, i) => !assigned.has(i));
  return {
    byPayment,
    creditsByPayment,
    unassignedPayments,
    unassignedReceipts: left.map(c => c.receiptId),
    afterLastPayment: left.filter(c => c.at > prevAt).map(c => c.receiptId),
  };
}

type BgPay = { status?: string; payment_id?: unknown; key?: unknown };
const statusOf = (p: BgPay) => String(p.status ?? '').toUpperCase();
/** Payments that can still pay: VOIDED ones are dropped. */
export const notVoided = <T extends BgPay>(payments: T[]): T[] => payments.filter(p => statusOf(p) !== 'VOIDED');
/** Ids of the payments not paid yet. BG goes REQUESTED, PROCESSING, PROCESSED, then PAID a day or two later (SENT is paid, VOIDED never pays). */
export const openPaymentIds = (payments: BgPay[]): Set<string> => new Set(payments.filter(p => /^(REQUESTED|PROCESSING|PROCESSED)$/.test(statusOf(p))).map(p => String(p.payment_id ?? p.key ?? '')));

/**
 * Receipts that are credited but not paid out yet (attributeReceipts must not count them as paid). `openPaymentIds` are the
 * payments not yet sent (REQUESTED; SENT counts as paid). Held: receipts of an open payment, and every unassigned credit except those in the
 * request window of an unassigned PAID payment. A credit left over after a PAID payment was matched by the subset fallback is in
 * no window, and is held: when unsure, it reads as "not paid yet".
 */
export function heldReceiptKeys(ledger: PaymentLedger, openPaymentIds: ReadonlySet<string>): Set<string> {
  const held = new Set<string>();
  for (const [pid, rids] of ledger.byPayment) if (openPaymentIds.has(pid)) for (const r of rids) held.add(r);
  for (const u of ledger.unassignedPayments) if (openPaymentIds.has(u.id)) for (const r of u.windowReceipts) held.add(r);
  const paidWindow = new Set<string>();
  for (const u of ledger.unassignedPayments) if (!openPaymentIds.has(u.id)) for (const r of u.windowReceipts) paidWindow.add(r);
  for (const r of ledger.unassignedReceipts) if (!paidWindow.has(r)) held.add(r);
  for (const r of ledger.afterLastPayment) held.add(r);
  return held;
}

/**
 * The feed with every row of 10 cents or less (a tracking bonus) under a reference no receipt has: it still adds up in the ledger, but a
 * late bonus no longer makes its paid-out receipt held. For display only; the sync holds such receipts.
 */
export const bonusRowsApart = (rows: BGActivity[]): BGActivity[] =>
  rows.map(r => r.reference_id && (centsOfRow(r) ?? 0) <= 10 ? { ...r, reference_id: `${r.reference_id}-bonus` } : r);

type FeedPayment = BgPay & { amount?: unknown; created_dt?: unknown };
/**
 * The ledger for an activity feed and the account's payments (voided ones dropped). ledger is null when the feed is unusable: no
 * receipt credits, or a live payment whose amount or time cannot be read. The counts are for the caller's log line.
 */
export function ledgerFromFeed(activities: BGActivity[], payments: FeedPayment[]): { ledger: PaymentLedger | null; credits: number; live: number; readable: number } {
  const credits = receiptCreditsOf(activities);
  const live = notVoided(payments); // a voided payment never paid: it must not take receipts from its PAID re-request
  const ledgerPays = live.flatMap(p => {
    const cents = toCents(p.amount), at = bgTime(p.created_dt);
    return cents != null && at != null ? [{ id: String(p.payment_id ?? p.key ?? ''), cents, at }] : [];
  });
  const usable = credits.length > 0 && ledgerPays.length === live.length;
  return { ledger: usable ? buildPaymentLedger(credits, ledgerPays) : null, credits: credits.length, live: live.length, readable: ledgerPays.length };
}

/**
 * A receipt as one payment paid it. BG can pay a receipt in parts, in separate payments, and its total_paid then holds one part or a
 * figure that is simply off, so the payment's own credit says what it paid. A credit over the total stays unexplained (total kept).
 */
function asPaidHere(receipt: unknown, rowCents: number): Record<string, unknown> {
  const r = receipt as Record<string, unknown>;
  const part = rowCents > 10 && rowCents < (toCents(r.total) ?? 0);
  return { ...r, paid: true, total_paid: part ? rowCents / 100 : r.total }; // BG unmarks a receipt it raised after paying it
}

/**
 * The receipts with total_paid raised to what the payments already sent credited them (at most the total). total_paid alone made two orders
 * paid in full look short. Never lowered: a payment the ledger could not solve is not in the sum. BG's list stopped saying which receipts
 * are paid (seen 2026-12-30): then what the sent payments credited is the only answer.
 */
export function withLedgerPaid(receipts: unknown[], ledger: PaymentLedger, openIds: ReadonlySet<string>): unknown[] {
  const paid = new Map<string, number>();
  for (const [pid, own] of ledger.creditsByPayment) if (!openIds.has(pid)) for (const [rid, c] of own) paid.set(rid, (paid.get(rid) ?? 0) + c);
  return receipts.map(raw => {
    const r = raw as Record<string, unknown>;
    const total = toCents(r.total), listed = toCents(r.total_paid);
    const cents = Math.min(paid.get(bgRefKey(r.receipt_id)) ?? 0, total ?? 0);
    if (r.paid === undefined && cents > 10) return { ...r, paid: true, total_paid: cents / 100 };
    return listed != null && cents > listed + 10 ? { ...r, total_paid: cents / 100 } : raw; // 10 cents: the tracking bonus is no payout
  });
}

/**
 * Cents per tracker order for the receipts one payment covers: each receipt is attributed to its order(s) exactly as the sync does
 * (order number, then tracking), the order's share being the receipt's total; whatever the receipt's activity amount holds above
 * its total (the 5 cent tracking reward) goes to the order with the largest share. The cents add up to the payment. null when a
 * receipt is unknown, maps to no tracker order, or its activity amount is not a few cents over its total.
 */
export function orderCentsOfReceipts(
  receiptIds: string[], receiptByKey: Map<string, unknown>, creditCents: Map<string, number>, orders: AttributionOrder[],
): Map<number, number> | null {
  const out = new Map<number, number>();
  let loose = 0;
  const opts = { creditedOnly: new Set<string>(), syncStartDate: null, cutoff: new Date(0) };
  // Cents by running total, so the parts add up to the rounded total (rounding each order alone can be 1 cent off).
  const sharesOf = (att: ReturnType<typeof attributeReceipts>) => {
    let run = 0, given = 0;
    return [...att.bgMatchedOrderIds].sort((a, b) => a - b).map(id => {
      run += att.inBalanceAmountByOrder.get(id) ?? 0;
      const cents = Math.round(run * 100) - given;
      given += cents;
      return { id, cents };
    });
  };
  // First pass: which receipts map to an order on their own (their total, and which orders they touch).
  const mapped: { orderIds: number[]; residual: number }[] = [];
  const mappedReceipts: unknown[] = [];
  for (const rid of new Set(receiptIds)) { // once per receipt: a repeated id would add its share again
    const receipt = receiptByKey.get(rid), rowCents = creditCents.get(rid);
    if (rowCents == null) return null;
    const paidHere = receipt == null ? null : asPaidHere(receipt, rowCents);
    const shares = paidHere == null ? [] : sharesOf(attributeReceipts(orders, [paidHere], opts));
    const residual = rowCents - shares.reduce((a, x) => a + x.cents, 0);
    // A few cents its receipt does not explain is the tracking bonus alone (the receipt's own money came in another payment): it rides
    // on the payment's largest order, so the orders still add up to the payment.
    if ((shares.length === 0 || residual < 0) && rowCents >= 1 && rowCents <= 10) { loose += rowCents; continue; }
    if (shares.length === 0 || residual < 0 || residual > 10) return null;
    mapped.push({ orderIds: shares.map(x => x.id), residual });
    mappedReceipts.push(paidHere);
  }
  // Second pass: the split over all the payment's receipts at once, so a shared box sees what the others already gave each order.
  const joint = new Map(sharesOf(attributeReceipts(orders, mappedReceipts, opts)).map(x => [x.id, x.cents]));
  for (const [id, c] of joint) if (c > 0) out.set(id, c);
  for (const m of mapped) {
    const top = [...m.orderIds].sort((a, b) => (joint.get(b) ?? 0) - (joint.get(a) ?? 0) || a - b)[0];
    out.set(top, (out.get(top) ?? 0) + m.residual);
  }
  if (out.size === 0) return null;
  if (loose > 0) { const [top] = [...out].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]; out.set(top, out.get(top)! + loose); }
  return out;
}

/** Order id -> what BG has requested for it but not sent yet, and the day it was requested. */
export type RequestedByOrder = Record<string, { cents: number; day: string | null }>;

export function requestedByOrder(payments: FeedPayment[], ledger: PaymentLedger, receiptByKey: Map<string, unknown>, orders: AttributionOrder[]): RequestedByOrder {
  const out: RequestedByOrder = {}, open = openPaymentIds(payments);
  for (const p of payments) {
    const id = String(p.payment_id ?? p.key ?? ''), receipts = ledger.byPayment.get(id);
    if (!open.has(id) || !receipts) continue;
    for (const [orderId, cents] of orderCentsOfReceipts(receipts, receiptByKey, ledger.creditsByPayment.get(id)!, orders) ?? []) {
      out[orderId] = { cents: (out[orderId]?.cents ?? 0) + cents, day: dayOf(String(p.created_dt ?? '')) };
    }
  }
  return out;
}

/** Adds the requested payment to what the group still owes for the order. It stays listed until the money is sent. */
export const withRequested = (items: MoneyItem[], requested: RequestedByOrder): MoneyItem[] => items.map(i => {
  const r = i.reason === 'short_paid' ? requested[String(i.orderId)] : undefined;
  return r ? { ...i, detail: `${i.detail}\nPayment requested${r.day ? ` ${r.day}` : ''}: $${(r.cents / 100).toFixed(2)}, not sent yet.` } : i;
});
