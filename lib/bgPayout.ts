// Planner for the automatic BuyingGroup payment request (ACH only). Pure: no I/O, no env, unit tested.
// The run (lib/bgPayoutRun.ts) reads BG, asks this for a plan and posts it.
//
// BG's own rules: one ACH per account per day, ACH payouts go out once a day, and a minimum amount per ACH.

import { bgTime } from './bgPaymentLedger.ts';

/** BG time, also in the "MM-DD-YYYY, HH:MM:SS" form (bgTime alone does not take the comma). */
export function payTime(v: unknown): number | null {
  return bgTime(String(v ?? '').replace(',', ''));
}

/** The only payment type this feature ever sends. Never E-CHECK, WIRE TRANSFER or BG_POINTS. */
export const ACH_PAYMENT_TYPE = 'ACH';
export const PAYOUT_MEMO = 'Auto request';
export const MIN_PAYOUT_FLOOR = 100;
export const DEFAULT_PAYOUT_MAX = 10000;
export const RECENT_MS = 24 * 3600 * 1000;
/** BG's created_dt has no zone and is read as UTC; if BG writes US local time it reads up to ~10h early.
 *  The recent-payment check widens by this so a request made yesterday evening never looks a day old. */
export const TZ_SLACK_MS = 12 * 3600 * 1000;

export type PayoutMode = 'off' | 'shadow' | 'on';
export type AchAccount = { key: string; default: boolean };
export type PayoutPayment = { created_dt?: unknown; pay_to?: unknown; [key: string]: unknown };

export type SkipReason =
  | 'off' | 'bad-balance' | 'no-minimum' | 'below-threshold' | 'already-today'
  | 'over-cap' | 'no-ach-account' | 'no-default-ach' | 'no-pay-to';

export type PayoutPlan =
  | { action: 'request'; amount: string; amountCents: number; achAccount: string; payTo: string }
  | { action: 'skip'; reason: SkipReason };

export function parseMode(v: string | undefined | null): PayoutMode {
  const s = (v ?? '').trim().toLowerCase();
  return s === 'on' || s === 'shadow' ? s : 'off';
}

/** BG_AUTO_PAYOUT_MAX: a positive number, else the default. */
export function parseMax(v: string | undefined | null): number {
  const n = Number((v ?? '').trim());
  return v && Number.isFinite(n) && n > 0 ? n : DEFAULT_PAYOUT_MAX;
}

/** A balance or minimum from BG (number or numeric string) as a number, or null. */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** Floor to whole cents (the small epsilon keeps 123.45 from floating down to 123.44). */
export function floorCents(n: number): number {
  return Math.floor(n * 100 + 1e-6);
}

export function centsToAmount(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** The user's name as BG has it: pay_to of the most recent payment that has one. */
export function pickPayTo(payments: PayoutPayment[]): string | null {
  let best: { at: number; v: string } | null = null;
  for (const p of payments) {
    const raw = p.pay_to ?? p.payTo;
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (!v) continue;
    const at = payTime(p.created_dt) ?? 0;
    if (!best || at > best.at) best = { at, v };
  }
  return best ? best.v : null;
}

/** The account BG's site picks: the one marked default, or the only one. null when it cannot tell. */
export function pickAchAccount(accounts: AchAccount[]): { key: string } | { reason: 'no-ach-account' | 'no-default-ach' } {
  const usable = accounts.filter(a => typeof a.key === 'string' && a.key !== '');
  if (usable.length === 0) return { reason: 'no-ach-account' };
  if (usable.length === 1) return { key: usable[0].key };
  const defaults = usable.filter(a => a.default === true);
  return defaults.length === 1 ? { key: defaults[0].key } : { reason: 'no-default-ach' };
}

export type PlanInput = {
  mode: PayoutMode;
  balance: unknown;
  achMinimum: unknown;
  accounts: AchAccount[];
  payments: PayoutPayment[];
  now: number;
  maxCap: number;
};

export function planPayout(i: PlanInput): PayoutPlan {
  const skip = (reason: SkipReason): PayoutPlan => ({ action: 'skip', reason });
  if (i.mode === 'off') return skip('off');
  const bal = num(i.balance);
  if (bal == null || bal <= 0) return skip('bad-balance');
  const min = num(i.achMinimum);
  if (min == null || min < 0) return skip('no-minimum');
  const cents = floorCents(bal);
  if (cents <= 0) return skip('bad-balance');
  const threshold = Math.max(MIN_PAYOUT_FLOOR, min);
  if (cents < Math.round(threshold * 100)) return skip('below-threshold');
  // Only payouts count. A CLAIM row is a claim reimbursement the group pays on its own, not one of our requests.
  const recent = i.payments.filter(p => String(p.type ?? '').trim().toUpperCase() !== 'CLAIM').some(p => {
    const at = payTime(p.created_dt);
    // An open request whose date cannot be read counts as recent: never risk a second one.
    if (at == null) return String(p.status ?? '').trim().toUpperCase() === 'REQUESTED';
    return at > i.now - RECENT_MS - TZ_SLACK_MS;
  });
  if (recent) return skip('already-today');
  if (cents > Math.round(i.maxCap * 100)) return skip('over-cap');
  const acct = pickAchAccount(i.accounts);
  if ('reason' in acct) return skip(acct.reason);
  const payTo = pickPayTo(i.payments);
  if (!payTo) return skip('no-pay-to');
  return { action: 'request', amount: centsToAmount(cents), amountCents: cents, achAccount: acct.key, payTo };
}

/** The save_request fields. payment_type is always ACH_PAYMENT_TYPE. */
export function requestFields(p: Extract<PayoutPlan, { action: 'request' }>): Record<string, string> {
  return { amount: p.amount, payment_type: ACH_PAYMENT_TYPE, pay_to: p.payTo, memo: PAYOUT_MEMO, ach_account: p.achAccount };
}

/** After a post: a payment that was not in the earlier list and has the requested amount. */
export function confirmNewPayment(
  before: Array<{ payment_id?: unknown; key?: unknown; amount?: unknown }>,
  after: Array<{ payment_id?: unknown; key?: unknown; amount?: unknown }>,
  amountCents: number,
): boolean {
  const id = (p: { payment_id?: unknown; key?: unknown }) => String(p.payment_id ?? p.key ?? '');
  const seen = new Set(before.map(id));
  return after.some(p => !seen.has(id(p)) && num(String(p.amount ?? '').replace(/[$,]/g, '')) != null
    && Math.round(Number(String(p.amount).replace(/[$,]/g, '')) * 100) === amountCents);
}
