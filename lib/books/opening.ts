// Opening balances: one `opening` entry dated the day before go-live. Re-running
// replaces it (reversal + new entry, via the reconciler). Orders placed before
// go-live are carried here instead of by purchase postings.
import { cents } from './money.ts';
import { submittedShare } from '../giftCardShare.ts';
import { dayBefore } from './dates.ts';
import type { DesiredEntry } from './desired.ts';
import type { LineInput } from './types.ts';
import {
  type OrderForBooks, bestEventDate, cashbackBaselineIdx, cashbackObs, cbTriple, eventsReached, nextCashbackStamp, isGiftCardOrder, orderDay, orderState, returnShares, sentBefore,
} from './orderPostings.ts';

export type OpeningInput = {
  /** Bank / cash accounts: LedgerAccount id and balance in cents. */
  banks: { accountId: number; cents: number }[];
  /** Amount owed per credit card (positive = owed). */
  cards: { cardId: number; cents: number }[];
  /** Loan balances owed. */
  loans: { loanId: number; cents: number }[];
  darkbloomCents: number;
  /** Payouts received but not yet deposited. */
  undepositedCents: number;
};

export const EMPTY_OPENING: OpeningInput = { banks: [], cards: [], loans: [], darkbloomCents: 0, undepositedCents: 0 };

export type OpeningResult = {
  desired: DesiredEntry[];
  stamps: { orderId: number; event: string; date: string; inferred: boolean }[];
  inventoryCents: number;
  receivableCents: number;
};

export function buildOpening(
  orders: OrderForBooks[],
  input: OpeningInput,
  opts: { goLive: string; now: Date; events: Map<number, Map<string, string>> },
): OpeningResult {
  const { goLive, now } = opts;
  const stampDay = dayBefore(goLive);
  const lines: LineInput[] = [];
  const stamps: OpeningResult['stamps'] = [];
  let inventoryCents = 0;
  let receivableCents = 0;

  for (const b of input.banks) if (b.cents) lines.push({ account: b.accountId, amountCents: b.cents, business: 'shared' });
  if (input.undepositedCents) lines.push({ account: 'undeposited_payouts', amountCents: input.undepositedCents });
  if (input.darkbloomCents) lines.push({ account: 'darkbloom_balance', amountCents: input.darkbloomCents, business: 'darkbloom' });
  for (const c of input.cards) if (c.cents) lines.push({ account: `card:${c.cardId}`, amountCents: -c.cents });
  for (const l of input.loans) if (l.cents) lines.push({ account: `loan:${l.loanId}`, amountCents: -l.cents, business: 'shared' });

  for (const o of orders) {
    if (o.cancelled || o.ignoredByRule) continue;
    if (orderDay(o) >= goLive) continue;
    const ev = opts.events.get(o.id) ?? new Map<string, string>();
    // An event counts as "before go-live" unless it was already stamped on/after go-live.
    const stampedHere = new Map(ev);
    for (const e of eventsReached(o, now, stampedHere)) {
      if (!stampedHere.has(e)) {
        const st = bestEventDate(o, e, { goLive, now, hasOpening: false });
        stamps.push({ orderId: o.id, event: e, date: st.date, inferred: st.inferred });
        stampedHere.set(e, st.date);
      }
    }
    const before = (e: string) => !stampedHere.has(e) || stampedHere.get(e)! < goLive;
    const st = orderState(o, now, stampedHere);
    const soldNow = st.sold && before('sold');
    const paidNow = st.paid && before('paid');
    const lostNow = st.lost && before('lost');
    const B = cents((o.cost ?? 0) + (o.shippingCost ?? 0) + (o.insuranceCost ?? 0));
    // Cashback as observed at go-live (the baseline stamp), so a later change posts as a delta, not twice.
    const base = cashbackObs(stampedHere)[0];
    if (!base) {
      const st0 = nextCashbackStamp(o, stampedHere, { goLive, now });
      if (st0) { stamps.push({ orderId: o.id, event: st0.event, date: st0.date, inferred: st0.inferred }); stampedHere.set(st0.event, st0.date); }
    }
    const obsAll = cashbackObs(stampedHere);
    const b0 = obsAll.length ? obsAll[cashbackBaselineIdx(obsAll, goLive)] : undefined;
    const c0 = b0 ?? cbTriple(o);
    const C = c0.cb + c0.pc + c0.ax;
    const buyer = o.buyerId != null ? `buyer:${o.buyerId}` : 'ar_unassigned';
    const sent = sentBefore(o.giftCards, goLive);
    const keep = !soldNow ? 1 : 1 - sent; // unsent cards of a partly sent order are still stock
    if (soldNow) {
      const claimed = (o.bgClaimPaidAmount ?? 0) > 0 && (o.bgClaimPaidAt ?? '').slice(0, 10) < goLive; // the group's final word: nothing more is owed
      if (!paidNow && !claimed && o.salePrice != null) {
        const s = Math.round(cents(o.salePrice) * sent / (submittedShare(o.giftCards) || 1)); // cards sent after go-live sell there
        if (s) { lines.push({ account: buyer, amountCents: s, orderId: o.id, business: 'resell' }); receivableCents += s; }
      }
      if (keep === 0) continue;
    }
    if (lostNow) continue;
    const shares = returnShares(o);
    const refunded = o.returns.filter(r => r.status === 'refunded' && before(`refunded:${r.id}`)).reduce((s, r) => s + (shares.get(r.id) ?? 0), 0);
    const inv = Math.round(Math.max(B - C - refunded, 0) * keep);
    if (inv) {
      lines.push({ account: isGiftCardOrder(o) ? 'inventory_giftcards' : 'inventory_goods', amountCents: inv, orderId: o.id, business: 'resell' });
      inventoryCents += inv;
    }
  }

  const sum = lines.reduce((s, l) => s + l.amountCents, 0);
  if (sum !== 0) lines.push({ account: 'opening_balance_equity', amountCents: -sum, business: 'shared' });
  const desired: DesiredEntry[] = lines.length === 0 ? [] : [{
    sourceKey: 'opening', date: stampDay, memo: `Opening balances as of ${goLive}`, source: 'opening', lines,
  }];
  return { desired, stamps, inventoryCents, receivableCents };
}

/** Ids of the user's bank / cash accounts (codes 1000-1099, no system key, not a card): the only valid opening bank targets. */
export function bankAccountIds(accounts: { id: number; code: string; systemKey: string | null; creditCardId: number | null }[]): Set<number> {
  return new Set(accounts.filter(a => /^10\d\d$/.test(a.code) && a.systemKey == null && a.creditCardId == null).map(a => a.id));
}
