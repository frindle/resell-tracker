// A commission owed to a person for an order they placed for the business. Pure: no database (commissionService.ts does the writes).
//
// Recorded:  Dr 6000 Commissions and fees (the order) / Cr 2600 Commissions payable, entry `commission:<id>`. It counts against the order's profit at once.
// Paid:      a bank DEBIT linked as kind `commission` (refId = the commission id) posts Dr 2600 / Cr the bank account (bankPostings.ts). No second expense.
//            Paid is derived from that link: undo the link and the commission is unpaid again.
// Unpaid only: amount and payee can be edited, and the commission deleted, only while no bank row is linked to it.
import type { DesiredEntry } from './desired.ts';

export const PAYEE_MAX = 80;
export const COMMISSION_KIND = 'commission';

export type CommissionChecked = { ok: true; amountCents: number; payee: string; date?: string } | { ok: false; error: string };
export type CommissionPatchChecked = { ok: true; amountCents?: number; payee?: string; date?: string } | { ok: false; error: string };

/** True for a real calendar day written YYYY-MM-DD (2026-02-30 and 2026-13-45 are not). */
export function isRealDay(d: unknown): d is string {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const [y, m, day] = d.split('-').map(Number);
  if (y < 1900 || y > 2200) return false;
  const t = new Date(Date.UTC(y, m - 1, day));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
}
const DATE_ERR = 'date must be a real calendar day, YYYY-MM-DD';

/** amountCents: a whole number above 0 (never dollars, never a fraction). */
export function checkAmountCents(a: unknown): string | null {
  return typeof a === 'number' && Number.isSafeInteger(a) && a > 0 ? null : 'amountCents must be a whole number of cents above 0';
}
/** payee: 1-80 characters once trimmed (inner runs of spaces collapse). Returns the cleaned name or an error. */
export function checkPayee(p: unknown): { ok: true; payee: string } | { ok: false; error: string } {
  const bad = { ok: false as const, error: `payee must be 1-${PAYEE_MAX} characters` };
  if (typeof p !== 'string') return bad;
  const t = p.trim().replace(/\s+/g, ' ');
  return t.length >= 1 && t.length <= PAYEE_MAX ? { ok: true, payee: t } : bad;
}

/** date is optional (it defaults to the order's day, set by the service); a present one must be a real day. */
export function checkCommission(i: { amountCents?: unknown; payee?: unknown; date?: unknown }): CommissionChecked {
  const e = checkAmountCents(i.amountCents);
  if (e) return { ok: false, error: e };
  const p = checkPayee(i.payee);
  if (!p.ok) return p;
  if (i.date !== undefined && !isRealDay(i.date)) return { ok: false, error: DATE_ERR };
  return { ok: true, amountCents: i.amountCents as number, payee: p.payee, ...(i.date !== undefined ? { date: i.date as string } : {}) };
}

/** An edit: each field is optional, but a present one is checked the same way; at least one must be present. */
export function checkCommissionPatch(i: { amountCents?: unknown; payee?: unknown; date?: unknown }): CommissionPatchChecked {
  const out: { amountCents?: number; payee?: string; date?: string } = {};
  if (i.date !== undefined) {
    if (!isRealDay(i.date)) return { ok: false, error: DATE_ERR };
    out.date = i.date;
  }
  if (i.amountCents !== undefined) {
    const e = checkAmountCents(i.amountCents);
    if (e) return { ok: false, error: e };
    out.amountCents = i.amountCents as number;
  }
  if (i.payee !== undefined) {
    const p = checkPayee(i.payee);
    if (!p.ok) return p;
    out.payee = p.payee;
  }
  if (out.amountCents === undefined && out.payee === undefined && out.date === undefined) return { ok: false, error: 'nothing to change: send amountCents, payee and/or date' };
  return { ok: true, ...out };
}

export type CommissionForBooks = { id: number; orderId: number; amountCents: number; payee: string; date: string };

/** The entry a commission should have posted. Dated before go-live: the opening carried it, nothing posts (like a cost). */
export function desiredCommissionEntries(list: CommissionForBooks[], goLive: string): DesiredEntry[] {
  return list.filter(c => c.date >= goLive && c.amountCents > 0).map(c => ({
    sourceKey: `commission:${c.id}`,
    date: c.date,
    memo: `Commission owed on order #${c.orderId}`,
    source: 'commission' as const,
    lines: [
      { account: 'exp_commissions', amountCents: c.amountCents, orderId: c.orderId, business: 'resell' as const, memo: 'Commission owed' },
      { account: 'commissions_payable', amountCents: -c.amountCents, orderId: c.orderId, business: 'resell' as const, memo: 'Commission owed' },
    ],
  }));
}

/**
 * The debit side of a bank row that pays a commission (the credit side is the bank account). Normally the payable it recorded.
 * Never a second expense, except when the commission is gone (its order was deleted, so its own entry was reversed): then the
 * payment is the expense. A commission recorded before go-live never posted its payable, so the opening balance equity clears.
 */
export function commissionPaymentAccount(commissionDay: string | undefined, goLive: string): string {
  if (commissionDay === undefined) return 'exp_commissions';
  return commissionDay < goLive ? 'opening_balance_equity' : 'commissions_payable';
}

export type CommissionLinkCheck = { status: 400 | 404 | 409; error: string } | null;

/** Why a bank row cannot be linked to this commission, or null. Exact amount only. */
export function commissionLinkRefusal(a: {
  txnAmountCents: number; mapped: boolean; commission: { amountCents: number; date?: string } | null; alreadyPaid: boolean;
  /** The bank row's day and the books' go-live day. Both given: a row before go-live cannot pay a commission recorded on/after it. */
  txnDay?: string; goLive?: string;
  /** Accounting is on but bank rows are not posting: the payable the commission opened would never be cleared. */
  bankPostingOff?: boolean;
}): CommissionLinkCheck {
  if (!a.commission) return { status: 404, error: 'commission not found' };
  if (a.txnAmountCents >= 0) return { status: 400, error: 'a commission is paid by a debit' };
  if (!a.mapped) return { status: 409, error: 'this account is not in your books; map it first' };
  if (a.alreadyPaid) return { status: 409, error: 'that commission is already paid' };
  if (Math.abs(a.txnAmountCents) !== a.commission.amountCents) return { status: 409, error: 'the bank row must equal the commission amount exactly' };
  const posts = a.goLive === undefined || a.commission.date === undefined || a.commission.date >= a.goLive; // the commission's own entry is in the books
  // A row dated before go-live posts nothing, so it could never clear the payable a post-go-live commission opened (and the opening cash already holds the payment).
  if (posts && a.txnDay !== undefined && a.goLive !== undefined && a.txnDay < a.goLive) {
    return { status: 409, error: `this bank row is dated ${a.txnDay}, before the books started on ${a.goLive}, so it cannot pay a commission recorded on or after that day; change the commission's date to before go-live, or pick a later row` };
  }
  if (posts && a.bankPostingOff) return { status: 409, error: 'bank posting is off, so this payment would not clear the commission in the books; turn on bank posting first' };
  return null;
}

/** Edit / delete are for an unpaid commission only. */
export function unpaidOnlyRefusal(paid: boolean, what: 'edit' | 'delete'): CommissionLinkCheck {
  return paid ? { status: 409, error: `a paid commission cannot be ${what === 'edit' ? 'edited' : 'deleted'}; undo its bank link first` } : null;
}

export type PayeeYearRow = { payee: string; paidCents: number; owedCents: number; count: number };
/**
 * Per-payee totals for one calendar year, for year-end forms. paid: commissions whose bank row posted in the year (cash basis).
 * owed: commissions recorded in the year and still unpaid. Payees match ignoring case and extra spaces; the earliest spelling is shown.
 */
export function payeeYearTotals(list: { payee: string; amountCents: number; date: string; paidDate: string | null }[], year: number): PayeeYearRow[] {
  const y = String(year);
  const by = new Map<string, PayeeYearRow>();
  const row = (payee: string) => {
    const key = payee.trim().replace(/\s+/g, ' ').toLowerCase();
    let r = by.get(key);
    if (!r) by.set(key, r = { payee: payee.trim().replace(/\s+/g, ' '), paidCents: 0, owedCents: 0, count: 0 });
    return r;
  };
  for (const c of [...list].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))) { // oldest first: the spelling shown is the earliest one
    if (c.paidDate != null ? c.paidDate.slice(0, 4) === y : c.date.slice(0, 4) === y) {
      const r = row(c.payee);
      if (c.paidDate != null) r.paidCents += c.amountCents; else r.owedCents += c.amountCents;
      r.count++;
    }
  }
  return [...by.values()].sort((a, b) => a.payee.localeCompare(b.payee));
}

/** Dollars a list of commissions takes off an order's profit. */
export const commissionDollars = (list: readonly { amountCents: number }[] | null | undefined): number => (list ?? []).reduce((n, c) => n + c.amountCents, 0) / 100;
