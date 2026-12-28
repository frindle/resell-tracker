// Pure: rows that are certainly not spending or income (both rows of a transfer, a card payment landing on a card).
import { saysCardCreditPayment } from '../books/bank/cardPayments.ts';
import { transferPairs } from './transferHints.ts';

type Item = { txnId: number; accountId: number; accountKind: string; date: string; cents: number; desc: string };
type Pick = { txnId: number; target: 'transfers' | 'card_payments' };

const PAYMENT_WORDS = /payment|pymt|pmt|autopay|epay|credit card/i;
const targetOf = (...descs: string[]): Pick['target'] => (descs.some(d => PAYMENT_WORDS.test(d)) ? 'card_payments' : 'transfers');

/** A lone debit is never picked: it may be rent. A txn appears once. */
export function autoSortPicks(i: { items: Item[] }): Pick[] {
  const byId = new Map(i.items.map(x => [x.txnId, x]));
  const out: Pick[] = [];
  const seen = new Set<number>();
  for (const [a, b] of transferPairs(i.items)) {
    const target = targetOf(byId.get(a)!.desc, byId.get(b)!.desc);
    out.push({ txnId: a, target }, { txnId: b, target });
    seen.add(a); seen.add(b);
  }
  for (const x of i.items) {
    if (seen.has(x.txnId) || x.cents <= 0 || x.accountKind !== 'credit' || !saysCardCreditPayment(x.desc)) continue;
    out.push({ txnId: x.txnId, target: targetOf(x.desc) });
    seen.add(x.txnId);
  }
  return out;
}
