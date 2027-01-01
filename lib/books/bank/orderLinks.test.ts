import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderIdsOf, linkSide, historyTotals, type HistoryRow } from './orderLinks.ts';

test('orderIdsOf reads every suggestion shape and the order links, once each; a plain personal link (refId 0) names none', () => {
  assert.deepEqual(orderIdsOf({ kind: 'order', orderIds: [5, 6] }, []), [5, 6]);
  assert.deepEqual(orderIdsOf({ kind: 'refund', returns: [{ returnId: 1, orderId: 7 }] }, []), [7]);
  assert.deepEqual(orderIdsOf({ kind: 'deposit', options: [{ parts: [{ orderId: 8 }, { orderId: 9 }] }, { parts: [{ orderId: 8 }] }] }, []), [8, 9]);
  assert.deepEqual(orderIdsOf({ kind: 'cashback', options: [{ units: [{ orderId: 3 }] }] }, []), [3]);
  assert.deepEqual(orderIdsOf({ kind: 'split', orderId: 4 }, []), [4]);
  assert.deepEqual(orderIdsOf(null, [{ kind: 'personal', refId: 0 }, { kind: 'personal', refId: 12 }, { kind: 'cost', refId: 99 }, { kind: 'payout', refId: 12 }]), [12]);
  assert.deepEqual(orderIdsOf({ kind: 'deposit', options: [null] }, []), []); // a damaged suggestion never throws
});

test('historyTotals sums by what a link means for the order; a shortfall moves no money', () => {
  const row = (links: [string, number][]): HistoryRow => ({ txnId: 1, postedDate: '2027-01-01', account: 'a', description: 'd', txnCents: 0, pending: false, undoable: false,
    links: links.map(([kind, cents]) => ({ kind, label: kind, cents, note: null, by: null, returnId: null })) });
  assert.deepEqual(historyTotals([row([['order_charge', 4000], ['personal', 500]]), row([['darkbloom_cost', 100]]), row([['order_refund', 300]]), row([['payout', 5700], ['payout_bonus', 5], ['payout_shortfall', 200]]), row([['cashback', 40]])]),
    { charged: 4600, refunded: 300, paid: 5705, cashback: 40 });
  assert.equal(linkSide('payout_shortfall'), null);
});
