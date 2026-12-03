import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestCancelRefunds, cancelRefundAutoPicks, type MatchCancelled, type MatchTxn, type MatchAccount, type Suggestion } from '../match.ts';
import { findCancelledNoRefund, cancelRefundKind } from './cancelRefund.ts';
import { desiredBankEntries } from '../bankPostings.ts';
import { reconcileMonth, recOk, REFUND_DUE_DAYS } from '../bankReconcile.ts';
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

test('link kind: Darkbloom takes the Darkbloom refund kind, a plain order the plain one', () => {
  assert.equal(cancelRefundKind(true), 'darkbloom_cost_refund');
  assert.equal(cancelRefundKind(false), 'order_cancel_refund');
});
test('list: the last charge counts, whatever the order of the rows', () => {
  const two = (a: string, b: string) => order({ charges: [
    { accountId: 1, creditCardId: 5, postedDate: a, cents: 3000, merchant: 'amazon' },
    { accountId: 1, creditCardId: 5, postedDate: b, cents: 2000, merchant: 'amazon' }] });
  for (const o of [two('2026-10-05', '2026-10-20'), two('2026-10-20', '2026-10-05')]) {
    const r = findCancelledNoRefund([o], '2026-10-30');
    assert.deepEqual(r.map(x => [x.lastChargeDate, x.daysSince, x.chargedCents]), [['2026-10-20', 10, 5000]]);
    assert.equal(findCancelledNoRefund([o], '2026-10-29').length, 0); // 9 days after the later charge
  }
});

test('match: every charge of the order must be on the card, from the merchant and in the window', () => {
  const two = (second: Partial<MatchCancelled['charges'][0]>) => order({ charges: [
    { accountId: 1, creditCardId: 5, postedDate: '2026-10-05', cents: 3000, merchant: 'amazon' },
    { accountId: 1, creditCardId: 5, postedDate: '2026-10-06', cents: 2000, merchant: 'amazon', ...second }] });
  assert.equal(run([credit({})], [two({})]).length, 1);
  assert.equal(run([credit({})], [two({ accountId: 3, creditCardId: 6 })]).length, 0); // one charge on another card
  assert.equal(run([credit({})], [two({ merchant: 'walmart' })]).length, 0);
  assert.equal(run([credit({})], [two({ postedDate: '2026-10-25' })]).length, 0); // charge after the credit
});
test('match: same account without a card matches; two different cardless accounts do not', () => {
  const plain: MatchAccount[] = [{ id: 4, last4: '3333', creditCardId: null }, { id: 5, last4: '3333', creditCardId: null }];
  const chargeOn = (id: number) => order({ charges: [{ accountId: id, creditCardId: null, postedDate: '2026-10-05', cents: 5000, merchant: 'amazon' }] });
  assert.equal(suggestCancelRefunds([credit({ accountId: 4 })], plain, [chargeOn(4)]).length, 1);
  assert.equal(suggestCancelRefunds([credit({ accountId: 5 })], plain, [chargeOn(4)]).length, 0);
});

const recBase = { accountId: 1, month: '2026-10', monthEnd: '2026-10-31', goLive: '2026-01-01', booksCents: 0 };
type RecIn = Parameters<typeof reconcileMonth>[0];
const recCancelled = (c: { cancelled: NonNullable<RecIn['cancelled']>; monthEnd?: string }, statement: number) =>
  reconcileMonth({ ...recBase, monthEnd: c.monthEnd ?? recBase.monthEnd, statements: [{ date: c.monthEnd ?? recBase.monthEnd, balanceCents: statement, source: 'manual' }], rows: [], cancelled: c.cancelled });
const canc = (o: Partial<NonNullable<RecIn['cancelled']>[0]> = {}) => ({ orderId: 7, day: '2026-10-01', charges: [{ postedDate: '2026-10-05', cents: 5000 }], refunds: [], ...o });

test('reconcile: a refund due explains the month for REFUND_DUE_DAYS after the last charge, then it is overdue and fails the gate', () => {
  assert.equal(REFUND_DUE_DAYS, 30);
  const at = (monthEnd: string) => recCancelled({ monthEnd, cancelled: [canc()] }, -5000);
  const ok = at('2026-11-04'); // day 30
  assert.deepEqual([ok.items[0].kind, ok.status, recOk(ok.status)], ['refund_due', 'explained', true]);
  const late = at('2026-11-05'); // day 31
  assert.deepEqual([late.items[0].kind, late.items[0].effectCents, late.status, recOk(late.status)], ['refund_overdue', 0, 'unexplained', false]);
  assert.equal(late.explainedCents, 0);
});
test('reconcile: only charges and refunds on or before the month end and on or after go-live count', () => {
  // a charge after the month end is not owed yet
  assert.equal(recCancelled({ cancelled: [canc({ charges: [{ postedDate: '2026-11-02', cents: 5000 }] })] }, 0).items.length, 0);
  // a refund after the month end does not reduce what is owed that month
  const r = recCancelled({ cancelled: [canc({ refunds: [{ postedDate: '2026-11-02', cents: 5000 }] })] }, -5000);
  assert.deepEqual([r.items[0].kind, r.items[0].effectCents], ['refund_due', 5000]);
  // a charge or refund from before go-live is carried by the opening
  assert.equal(recCancelled({ cancelled: [canc({ day: '2026-01-05', charges: [{ postedDate: '2025-12-30', cents: 5000 }] })] }, 0).items.length, 0);
  const ref = recCancelled({ monthEnd: '2026-01-20', cancelled: [canc({ day: '2026-01-05', charges: [{ postedDate: '2026-01-06', cents: 5000 }], refunds: [{ postedDate: '2025-12-31', cents: 5000 }] })] }, -5000);
  assert.equal(ref.items[0].effectCents, 5000);
  // a cancelled order dated before go-live is never listed
  assert.equal(recCancelled({ cancelled: [canc({ day: '2025-12-20' })] }, 0).items.length, 0);
});
test('reconcile: nothing owed when refunded in full or over', () => {
  assert.equal(recCancelled({ cancelled: [canc({ refunds: [{ postedDate: '2026-10-20', cents: 5000 }] })] }, 0).items.length, 0);
  assert.equal(recCancelled({ cancelled: [canc({ refunds: [{ postedDate: '2026-10-20', cents: 6000 }] })] }, 0).items.length, 0);
});

test('books: the refund of a cancelled order from before go-live clears opening equity, mirroring its charge', () => {
  const args = (kind: string, charge: string) => ({
    rows, accounts, goLive: '2026-10-01', orderDays: new Map([[7, '2026-09-20']]),
    links: [{ txnId: 1, kind: charge, refId: 7, amountCents: 5000 }, { txnId: 2, kind, refId: 7, amountCents: 5000 }],
  });
  const es = desiredBankEntries(args('order_cancel_refund', 'order_charge'));
  assert.equal(es.length, 2);
  const net = new Map<string, number>();
  for (const e of es) for (const l of e.lines) net.set(String(l.account), (net.get(String(l.account)) ?? 0) + l.amountCents);
  assert.deepEqual([...net.values()].every(v => v === 0), true); // charge and refund net to zero on both accounts
  assert.equal(es.some(e => e.sourceKey === 'bank:2:opening'), true);
  // after go-live nothing is posted for either row
  assert.deepEqual(desiredBankEntries({ ...args('order_cancel_refund', 'order_charge'), orderDays: new Map([[7, '2026-10-02']]) }), []);
});
