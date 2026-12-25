// What bank rows post (source `bank:<txnId>`), built from BankMatch links. Pure: no database.
//
// The one rule that prevents double counting: orders, costs, the tally and the opening post their own entries.
// A bank row linked to one of them posts nothing for that part. A row posts only what no other source covers:
//   - transfers between the user's own accounts (and to/from an unmapped personal account), and a card payment with no card-side row (as a transfer to that card),
//   - personal spending (owner draw / contribution),
//   - the pre-go-live case: a charge for an order dated before go-live (the opening card balance did not include it),
//   - credits that clear cashback receivables (card: Dr card, Cr the receivable; portal: Dr cash, Cr 1310),
//   - Darkbloom payouts (Dr cash, Cr Darkbloom balance 1500).
//   - a debit linked to a commission owed (kind `commission`): Dr 2600 Commissions payable, Cr cash. The commission posted the expense, so this posts none.
//   - deposits that clear payouts (Dr cash, Cr 1100 per order; a payout_bonus link adds Cr 4300 Other income; a classified shortfall adds Dr 6000 fee or Dr 4100 returns, Cr 1100).
// A pre-go-live payout's deposit clears 1100 the same way: the opening carried it in undepositedCents. A row with several parts posts ONE entry (`bank:<id>`): same-key
// entries are merged, because the reconciler keeps one entry per sourceKey.
import { MOVE_ACCOUNT, MOVE_MEMO } from './bank/moves.ts';
import { interestAccountKey, interestBusiness } from './bank/interest.ts';
import type { DesiredEntry } from './desired.ts';
import { commissionPaymentAccount, COMMISSION_KIND } from './commission.ts';
import type { AcctRef, LineInput } from './types.ts';
import { saysCardCreditPayment } from './bank/cardPayments.ts';

export type BankAcctForBooks = { id: number; creditCardId: number | null; ledgerAccountId: number | null; /** resell | darkbloom | shared; the mapped ledger account's business. Unset = shared. */ business?: string | null };
export type BankRowForBooks = { id: number; accountId: number; postedDate: string; amountCents: number; pending: boolean; description: string };
export type BankLinkForBooks = { txnId: number; kind: string; refId: number; amountCents: number; note?: string | null };

/** The ledger account a bank account's rows post against, or null when the account is not mapped. */
export function accountRef(a: BankAcctForBooks | undefined): AcctRef | null {
  if (!a) return null;
  if (a.creditCardId != null) return `card:${a.creditCardId}`;
  if (a.ledgerAccountId != null) return a.ledgerAccountId;
  return null;
}

/**
 * A cashback link's note says which receivables it clears: `cb=<cents>,ax=<cents>` (card statement credit: cashback and
 * Amex offer parts) or `portal`. Anything unreadable on a card link is treated as all card cashback.
 */
export function cashbackNote(parts: { cb?: number; ax?: number; portal?: boolean }): string {
  if (parts.portal) return 'portal';
  return [parts.cb ? `cb=${parts.cb}` : '', parts.ax ? `ax=${parts.ax}` : ''].filter(Boolean).join(',');
}
export function parseCashbackNote(note: string | null | undefined, amount: number): { cb: number; ax: number; portal: number } {
  if (note === 'portal') return { cb: 0, ax: 0, portal: amount };
  const cb = Number(/(?:^|,)cb=(\d+)/.exec(note ?? '')?.[1] ?? 0);
  const ax = Number(/(?:^|,)ax=(\d+)/.exec(note ?? '')?.[1] ?? 0);
  return cb + ax === amount && cb + ax > 0 ? { cb, ax, portal: 0 } : { cb: amount, ax: 0, portal: 0 };
}

export const isMapped = (a: BankAcctForBooks | undefined) => accountRef(a) != null;

/** A payout_shortfall link's note: `shortfall:fee|returns|more`. Anything else posts nothing (the order stays undeposited). */
export const shortfallClass = (note: string | null | undefined): 'fee' | 'returns' | 'more' | null => {
  const m = /^shortfall:(fee|returns|more)$/.exec(note ?? '');
  return m ? (m[1] as 'fee' | 'returns' | 'more') : null;
};

const SHARED = 'shared' as const;
const ln = (account: AcctRef, amountCents: number, memo?: string): LineInput => ({ account, amountCents, business: SHARED, memo: memo ?? null });
/** Every card payment is a transfer. One onto a mixed-use card from an account not in Books (the card row's Card payment button,
 * stored as a personal link) posts against the card-payment transfers account: neither a draw nor a contribution. */
const ownerIn = (ref: AcctRef): AcctRef => (typeof ref === 'string' && ref.startsWith('card:') ? 'card_payment_transfers' : 'owner_contributions');

/** Entry for money moving between two rows (or one row and a personal account). null when nothing should post. */
function transferLines(row: BankRowForBooks, other: BankRowForBooks | undefined, accts: Map<number, BankAcctForBooks>, amount: number): LineInput[] | null {
  const mine = accountRef(accts.get(row.accountId));
  const theirs = other ? accountRef(accts.get(other.accountId)) : null;
  if (mine != null && theirs != null && other) {
    if (Math.sign(row.amountCents) === Math.sign(other.amountCents)) return null;
    const [pos, neg] = row.amountCents > 0 ? [mine, theirs] : [theirs, mine];
    return [ln(pos, amount), ln(neg, -amount)];
  }
  const ref = mine ?? theirs;
  if (ref == null) return null;
  const amt = mine != null ? row.amountCents : other!.amountCents;
  return amt < 0 ? [ln('owner_draws', amount), ln(ref, -amount)] : [ln(ref, amount), ln(ownerIn(ref), -amount)];
}

export function desiredBankEntries(input: {
  rows: BankRowForBooks[];
  links: BankLinkForBooks[];
  accounts: BankAcctForBooks[];
  /** order id -> its order day (YYYY-MM-DD), for the pre-go-live rule */
  orderDays: Map<number, string>;
  goLive: string;
  /** commission id -> the day it was recorded; a commission missing here is gone (its order was deleted). Optional: no commission links, no need. */
  commissionDays?: Map<number, string>;
}): DesiredEntry[] {
  const { goLive } = input;
  const rows = new Map(input.rows.map(r => [r.id, r]));
  const accts = new Map(input.accounts.map(a => [a.id, a]));
  const byTxn = new Map<number, BankLinkForBooks[]>();
  for (const l of input.links) (byTxn.get(l.txnId) ?? byTxn.set(l.txnId, []).get(l.txnId)!).push(l);
  const out: DesiredEntry[] = [];
  const preUsed = new Map<number, number>();

  for (const row of [...input.rows].sort((a, b) => a.id - b.id)) {
    if (row.pending || row.postedDate < goLive) continue;
    const links = byTxn.get(row.id) ?? [];
    const ref = accountRef(accts.get(row.accountId));

    // Transfers: posted once, on the lower id, dated the earlier of the two rows.
    for (const l of links.filter(x => x.kind === 'transfer')) {
      const other = rows.get(l.refId);
      if (other && other.id < row.id) continue; // the lower id's turn posts it
      if (other && other.pending) continue;
      const date = other && other.postedDate < row.postedDate ? other.postedDate : row.postedDate;
      if (date < goLive) continue;
      const lines = transferLines(row, other, accts, l.amountCents);
      if (!lines) continue;
      out.push({ sourceKey: `bank:${row.id}`, date, memo: `Transfer, ${row.description}`, source: 'bank', lines });
    }

    // Card payment with no card-side row: posts as a transfer to that card (a synthetic row on the card account, the other way).
    for (const l of links.filter(x => x.kind === 'card_payment')) {
      const card = accts.get(l.refId);
      if (!card || card.creditCardId == null || accts.get(row.accountId)?.creditCardId != null || row.amountCents >= 0) continue;
      const lines = transferLines(row, { id: 0, accountId: card.id, postedDate: row.postedDate, amountCents: -row.amountCents, pending: false, description: '' }, accts, l.amountCents);
      if (!lines) continue;
      out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `Card payment, ${row.description}`, source: 'bank', lines });
    }

    // Personal: on a mapped account only. A debit is a draw, a credit is a contribution (on a card: a payment is a transfer, ownerIn; any other credit is a refund, back to draws).
    const personal = links.find(x => x.kind === 'personal');
    if (personal && ref != null) {
      const a = personal.amountCents;
      const isCard = typeof ref === 'string' && ref.startsWith('card:');
      const lines = row.amountCents < 0 ? [ln('owner_draws', a), ln(ref, -a)] : [ln(ref, a), ln(isCard && !saysCardCreditPayment(row.description) ? 'owner_draws' : ownerIn(ref), -a)];
      out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `Personal, ${row.description}`, source: 'bank', lines });
    }

    // Before go-live: a charge for an order dated before it. The opening carried the inventory but not the card
    // balance, so the charge clears opening balance equity.
    if (ref != null && row.amountCents < 0) {
      let pre = 0;
      for (const l of links) {
        if (l.kind !== 'order_charge') continue;
        const day = input.orderDays.get(l.refId);
        if (day != null && day < goLive) pre += l.amountCents;
      }
      if (pre > 0) {
        out.push({
          sourceKey: `bank:${row.id}:opening`, date: row.postedDate, memo: `Charge for an order before go-live, ${row.description}`, source: 'bank',
          lines: [ln('opening_balance_equity', pre), ln(ref, -pre)],
        });
      }
    }
    // The refund of a cancelled order from before go-live mirrors its charge above: the card balance clears opening balance equity.
    if (ref != null && row.amountCents > 0) {
      let pre = 0;
      for (const l of links) {
        if (l.kind !== 'order_cancel_refund') continue;
        const day = input.orderDays.get(l.refId);
        if (day != null && day < goLive) pre += l.amountCents;
      }
      if (pre > 0) {
        out.push({
          sourceKey: `bank:${row.id}:opening`, date: row.postedDate, memo: `Refund of a cancelled order before go-live, ${row.description}`, source: 'bank',
          lines: [ln(ref, pre), ln('opening_balance_equity', -pre)],
        });
      }
    }
    // Darkbloom top-up or cost paid from a mapped account (also entered in bloom-ledger, whose tally books it as paid by
    // the owner): Dr Owner contributions / Due to owner, Cr the account.
    if (ref != null && row.amountCents < 0) {
      for (const l of links) {
        if (l.kind !== 'darkbloom_topup' && l.kind !== 'darkbloom_cost' && l.kind !== 'utility') continue;
        out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `${MOVE_MEMO[l.kind]}, ${row.description}`, source: 'bank', lines: [ln(MOVE_ACCOUNT[l.kind], l.amountCents), ln(ref, -l.amountCents)] });
      }
    }
    // A commission paid by this debit: clears the payable the commission recorded. Never an expense of its own (the commission posted it).
    if (ref != null && row.amountCents < 0) {
      for (const l of links) {
        if (l.kind !== COMMISSION_KIND) continue;
        const acct = commissionPaymentAccount(input.commissionDays?.get(l.refId), goLive);
        out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `Commission paid, ${row.description}`, source: 'bank', lines: [ln(acct, l.amountCents), ln(ref, -l.amountCents)] });
      }
    }
    // Cashback credit, Darkbloom payout, interest earned: credits on a mapped account.
    if (ref != null && row.amountCents > 0) {
      for (const l of links) {
        // The refund of a cancelled Darkbloom purchase reverses the cost above (bloom-ledger voided its own side): Dr account, Cr Due to owner.
        if (l.kind === 'darkbloom_cost_refund') {
          // The part of it that returns a charge made before go-live (never posted) clears opening balance equity, like a regular cancel refund.
          const preSum = (kind: string) => input.links.filter(x => x.kind === kind && x.refId === l.refId && (rows.get(x.txnId)?.postedDate ?? goLive) < goLive).reduce((n, x) => n + x.amountCents, 0);
          const preCharged = Math.max(0, preSum('darkbloom_cost') - preSum('darkbloom_cost_refund')); // a refund already in the opening balance used up its part of the charge
          const pre = Math.min(l.amountCents, preCharged - (preUsed.get(l.refId) ?? 0)), rest = l.amountCents - pre;
          preUsed.set(l.refId, (preUsed.get(l.refId) ?? 0) + pre); // each pre-go-live charge clears opening equity once, across all the refunds of the order
          if (pre > 0) out.push({ sourceKey: `bank:${row.id}:opening`, date: row.postedDate, memo: `Refund of a Darkbloom cost from before go-live, ${row.description}`, source: 'bank', lines: [ln(ref, pre), ln('opening_balance_equity', -pre)] });
          if (rest > 0) out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `Darkbloom cost refunded to this account, ${row.description}`, source: 'bank', lines: [ln(ref, rest), ln(MOVE_ACCOUNT.darkbloom_cost, -rest)] });
        } else if (l.kind === 'cashback') {
          const p = parseCashbackNote(l.note, l.amountCents);
          const lines: LineInput[] = [ln(ref, l.amountCents)];
          if (p.cb) lines.push({ ...ln('cashback_card_recv', -p.cb), orderId: l.refId });
          if (p.ax) lines.push({ ...ln('amex_offer_recv', -p.ax), orderId: l.refId });
          if (p.portal) lines.push({ ...ln('cashback_portal_recv', -p.portal), orderId: l.refId });
          out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `Cashback received, ${row.description}`, source: 'bank', lines });
        } else if (l.kind === 'interest') {
          // Interest goes to the business of the account it was earned in (Schedule B either way; the P&L splits it by business).
          const biz = interestBusiness(accts.get(row.accountId)?.business);
          out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `${MOVE_MEMO[l.kind]}, ${row.description}`, source: 'bank', lines: [ln(ref, l.amountCents), { ...ln(interestAccountKey(biz), -l.amountCents), business: biz }] });
        } else if (l.kind === 'cash_back') {
          out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `${MOVE_MEMO[l.kind]}, ${row.description}`, source: 'bank', lines: [ln(ref, l.amountCents), { ...ln(MOVE_ACCOUNT[l.kind], -l.amountCents), business: 'resell' }] });
        } else if (l.kind === 'darkbloom') {
          out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `${MOVE_MEMO[l.kind]}, ${row.description}`, source: 'bank', lines: [ln(ref, l.amountCents), ln(MOVE_ACCOUNT[l.kind], -l.amountCents)] });
        }
      }
    }
    // Deposit: cash in, 1100 out per order; a fee or returns shortfall is the rest of what the buyer owed us on that order.
    if (ref != null && row.amountCents > 0) {
      const pays = links.filter(l => l.kind === 'payout');
      if (pays.length > 0) {
        // A pre-scan bonus (BuyingGroup) is cash above what the orders were owed: it is income, not a clearing of 1100.
        const bonuses = links.filter(l => l.kind === 'payout_bonus');
        const cash = pays.reduce((a, l) => a + l.amountCents, 0) + bonuses.reduce((a, l) => a + l.amountCents, 0);
        const lines: LineInput[] = [ln(ref, cash)];
        for (const l of pays) {
          // A negative part is a fee clawback, not a payout: it is an expense, and it must not reopen the order's 1100 balance.
          if (l.amountCents < 0) lines.push({ ...ln('exp_commissions', -l.amountCents), orderId: l.refId, business: 'resell', memo: 'Fee clawback' });
          else lines.push({ ...ln('undeposited_payouts', -l.amountCents), orderId: l.refId, business: 'resell' });
        }
        for (const l of bonuses) lines.push({ ...ln('other_income', -l.amountCents), orderId: l.refId, business: 'resell', memo: 'Pre-scan bonus' });
        for (const l of links.filter(x => x.kind === 'payout_shortfall')) {
          const c = shortfallClass(l.note);
          if (c !== 'fee' && c !== 'returns') continue;
          lines.push({ ...ln(c === 'fee' ? 'exp_commissions' : 'returns_allowances', l.amountCents), orderId: l.refId, business: 'resell', memo: `Payout shortfall (${c})` });
          lines.push({ ...ln('undeposited_payouts', -l.amountCents), orderId: l.refId, business: 'resell' });
        }
        out.push({ sourceKey: `bank:${row.id}`, date: row.postedDate, memo: `Payout deposit, ${row.description}`, source: 'bank', lines });
      }
    }
    // order_charge (rest), order_refund, order_cancel_refund (the order is cancelled and posts nothing, so the charge and its credit net to zero; before go-live, see above), cost, reversal_pair, ignore: nothing here, the order / cost / return posts it.
  }
  return mergeSameKey(out);
}

/** One entry per sourceKey: a row with two parts (transfer + personal, several cashback links) must not lose one. */
export function mergeSameKey(entries: DesiredEntry[]): DesiredEntry[] {
  const byKey = new Map<string, DesiredEntry>();
  for (const e of entries) {
    const prev = byKey.get(e.sourceKey);
    if (!prev) { byKey.set(e.sourceKey, e); continue; }
    byKey.set(e.sourceKey, {
      ...prev,
      date: e.date < prev.date ? e.date : prev.date,
      memo: prev.memo.split('; ').includes(e.memo) ? prev.memo : `${prev.memo}; ${e.memo}`,
      lines: [...prev.lines, ...e.lines],
    });
  }
  return [...byKey.values()];
}

