// Pure: rows that are certainly not spending or income (both rows of a transfer, a card payment landing on a card).
import { saysCardCreditPayment } from '../books/bank/cardPayments.ts';
import { transferPairs } from './transferHints.ts';

type Item = { txnId: number; accountId: number; accountKind: string; date: string; cents: number; desc: string; /** Books has not placed it, so equal amounts alone prove nothing */ open?: boolean; /** Books suggests it pays a card */ paysCard?: boolean };
type Pick = { txnId: number; target: 'transfers' | 'card_payments' };

/** Money landing on a card that reads as a payment, not a refund. */
export const isCardCredit = (x: { cents: number; desc: string }, accountKind: string | undefined) => x.cents > 0 && accountKind === 'credit' && saysCardCreditPayment(x.desc);

const PAYMENT_WORDS = /payment|pymt|pmt|autopay|epay|credit card/i;
const targetOf = (...descs: string[]): Pick['target'] => (descs.some(d => PAYMENT_WORDS.test(d)) ? 'card_payments' : 'transfers');

/** A lone debit is never picked (it may be rent) unless Books itself ties it to a card. A txn appears once. */
export function autoSortPicks(i: { items: Item[] }): Pick[] {
  const byId = new Map(i.items.map(x => [x.txnId, x]));
  const out: Pick[] = [];
  const seen = new Set<number>();
  for (const [a, b] of transferPairs(i.items.filter(x => !x.open))) {
    const target = targetOf(byId.get(a)!.desc, byId.get(b)!.desc);
    out.push({ txnId: a, target }, { txnId: b, target });
    seen.add(a); seen.add(b);
  }
  for (const x of i.items) {
    if (seen.has(x.txnId) || !(x.paysCard || isCardCredit(x, x.accountKind))) continue;
    out.push({ txnId: x.txnId, target: x.paysCard ? 'card_payments' : targetOf(x.desc) });
    seen.add(x.txnId);
  }
  return out;
}
