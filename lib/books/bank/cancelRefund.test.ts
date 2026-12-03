import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestCancelRefunds, cancelRefundAutoPicks, type MatchCancelled, type MatchTxn, type MatchAccount, type Suggestion } from '../match.ts';
import { findCancelledNoRefund } from './cancelRefund.ts';
import { desiredBankEntries } from '../bankPostings.ts';
import { reconcileMonth } from '../bankReconcile.ts';
import { acceptOptions } from './acceptOptions.ts';

const accts: MatchAccount[] = [{ id: 1, last4: '1111', creditCardId: 5 }, { id: 2, last4: '1111', creditCardId: 5 }, { id: 3, last4: '2222', creditCardId: 6 }];
const credit = (o: Partial<MatchTxn>): MatchTxn => ({ id: 100, accountId: 1, postedDate: '2026-10-20', amountCents: 5000, description: 'AMAZON.COM REFUND', matchStatus: 'unmatched', ...o });
const order = (o: Partial<MatchCancelled> = {}): MatchCancelled => ({
  orderId: 7, darkbloom: false, refundedCents: 0,
  charges: [{ accountId: 1, creditCardId: 5, postedDate: '2026-10-05', cents: 5000, merchant: 'amazon' }], ...o,
});
const run = (t: MatchTxn[], c: MatchCancelled[]) => suggestCancelRefunds(t, accts, c);

test('a credit of the charge, same card and merchant, 0-60 days later is suggested', () => {
  assert.deepEqual(run([credit({})], [order()]), [{ txnId: 100, orders: [{ orderId: 7, darkbloom: false }] }]);
  assert.equal(run([credit({ accountId: 2 })], [order()]).length, 1); // same creditCardId, other feed account
});
test('wrong card, merchant, amount, or window is not suggested', () => {
  assert.equal(run([credit({ accountId: 3 })], [order()]).length, 0);
  assert.equal(run([credit({ description: 'WALMART REFUND' })], [order()]).length, 0);
  assert.equal(run([credit({ amountCents: 4999 })], [order()]).length, 0);
  assert.equal(run([credit({ postedDate: '2026-10-04' })], [order()]).length, 0);
  assert.equal(run([credit({ postedDate: '2026-12-05' })], [order()]).length, 0); // 61 days
  assert.equal(run([credit({ postedDate: '2026-12-04' })], [order()]).length, 1); // 60 days
  assert.equal(run([credit({ matchStatus: 'matched' })], [order()]).length, 0);
});
test('one of several charges, or their sum, fits; an already refunded order only for what is left', () => {
  const two = order({ charges: [
    { accountId: 1, creditCardId: 5, postedDate: '2026-10-05', cents: 3000, merchant: 'amazon' },
    { accountId: 1, creditCardId: 5, postedDate: '2026-10-06', cents: 2000, merchant: 'amazon' }] });
  assert.equal(run([credit({ amountCents: 3000 })], [two]).length, 1);
  assert.equal(run([credit({ amountCents: 5000 })], [two]).length, 1);
  assert.equal(run([credit({ amountCents: 2500 })], [two]).length, 0);
  assert.equal(run([credit({ amountCents: 2000 })], [{ ...two, refundedCents: 3000 }]).length, 1);
  assert.equal(run([credit({ amountCents: 3000 })], [{ ...two, refundedCents: 3000 }]).length, 0);
  assert.equal(run([credit({})], [order({ refundedCents: 5000 })]).length, 0);
});
test('auto pick: one order, offered to one credit only', () => {
  const sug = (txns: MatchTxn[], c: MatchCancelled[]) => new Map<number, Suggestion>(run(txns, c).map(s => [s.txnId, { kind: 'cancel_refund', orders: s.orders }]));
  assert.equal(cancelRefundAutoPicks(sug([credit({})], [order()])).get(100)?.orderId, 7);
  assert.equal(cancelRefundAutoPicks(sug([credit({}), credit({ id: 101 })], [order()])).size, 0); // two equal credits, one order
  assert.equal(cancelRefundAutoPicks(sug([credit({})], [order(), order({ orderId: 8 })])).size, 0); // two orders fit
});
test('Darkbloom flag rides along; accept buttons name the order', () => {
  const s = run([credit({})], [order({ darkbloom: true })])[0];
  assert.equal(s.orders[0].darkbloom, true);
  const labels = acceptOptions({ kind: 'cancel_refund', orders: [{ orderId: 7, darkbloom: false }, { orderId: 8, darkbloom: false }] }, String).map(o => o.body.orderId);
  assert.deepEqual(labels, [7, 8]);
});

test('list: charged, no refund, 10+ days after the last charge', () => {
  assert.deepEqual(findCancelledNoRefund([order()], '2026-10-15').map(r => [r.orderId, r.chargedCents, r.daysSince]), [[7, 5000, 10]]);
  assert.equal(findCancelledNoRefund([order()], '2026-10-14').length, 0);
  assert.equal(findCancelledNoRefund([order({ refundedCents: 5000 })], '2026-11-30').length, 0);
});

const rows = [
  { id: 1, accountId: 1, postedDate: '2026-10-05', amountCents: -5000, pending: false, description: 'AMAZON' },
  { id: 2, accountId: 1, postedDate: '2026-10-20', amountCents: 5000, pending: false, description: 'AMAZON REFUND' },
];
const accounts = [{ id: 1, creditCardId: 5, ledgerAccountId: null }];

test('books: a Darkbloom cost refund reverses the cost exactly; a plain cancelled order posts nothing for either row', () => {
  const links = (kind: string, charge: string) => [
    { txnId: 1, kind: charge, refId: 7, amountCents: 5000 },
    { txnId: 2, kind, refId: 7, amountCents: 5000 },
  ];
  const plain = desiredBankEntries({ rows, links: links('order_cancel_refund', 'order_charge'), accounts, orderDays: new Map([[7, '2026-10-01']]), goLive: '2026-01-01' });
  assert.deepEqual(plain, []);
  const db = desiredBankEntries({ rows, links: links('darkbloom_cost_refund', 'darkbloom_cost'), accounts, orderDays: new Map(), goLive: '2026-01-01' });
  assert.equal(db.length, 2);
  const net = new Map<string, number>();
  for (const e of db) for (const l of e.lines) net.set(String(l.account), (net.get(String(l.account)) ?? 0) + l.amountCents);
  assert.deepEqual([...net.values()].every(v => v === 0), true);
});

test('reconcile: a cancelled, charged order with no refund is explained; once refunded the month ties', () => {
  const base = { accountId: 1, month: '2026-10', monthEnd: '2026-10-31', goLive: '2026-01-01', booksCents: 0 };
  const rec = (refunds: { postedDate: string; cents: number }[], statement: number) => reconcileMonth({
    ...base, statements: [{ date: '2026-10-31', balanceCents: statement, source: 'manual' }],
    rows: [{ id: 1, postedDate: '2026-10-05', amountCents: -5000, pending: false, matchStatus: 'matched', description: 'AMAZON' }],
    cancelled: [{ orderId: 7, day: '2026-10-01', charges: [{ postedDate: '2026-10-05', cents: 5000 }], refunds }],
  });
  const open = rec([], -5000);
  assert.equal(open.status, 'explained');
  assert.equal(open.items[0].kind, 'refund_due');
  assert.equal(rec([{ postedDate: '2026-10-20', cents: 5000 }], 0).status, 'tied');
});
