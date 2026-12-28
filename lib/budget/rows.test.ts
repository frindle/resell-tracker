import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetRows, splitAssign, sliceRows, fits, type TxnIn } from './rows.ts';

const t = (id: number, amountCents: number, extra: Partial<TxnIn> = {}): TxnIn =>
  ({ id, bankAccountId: 1, postedDate: '2026-11-10', amountCents, description: 'ACME CAFE 1234', pending: false, matchStatus: 'unmatched', ...extra });

test('links mode: only the personal part counts, capped at the row, sign kept', () => {
  const rows = budgetRows(
    [t(1, -10000), t(2, -2500), t(3, -700), t(4, 5000), t(5, -300, { matchStatus: 'ignored' }), t(6, -100, { pending: true })],
    [{ txnId: 1, amountCents: 4000 }, { txnId: 2, amountCents: 9000 }, { txnId: 4, amountCents: 1000 }, { txnId: 5, amountCents: 300 }, { txnId: 6, amountCents: 100 }],
    'links');
  assert.deepEqual(rows.map(r => [r.txnId, r.countedCents]), [[1, -4000], [2, -2500], [4, 1000]]);
});

test('all mode: every settled non-zero row counts in full', () => {
  const rows = budgetRows([t(1, -10000), t(2, 0), t(3, 700), t(4, -5, { pending: true }), t(5, -6, { matchStatus: 'ignored' })], [], 'all');
  assert.deepEqual(rows.map(r => [r.txnId, r.countedCents, r.key]), [[1, -10000, 'acme cafe'], [3, 700, 'acme cafe']]);
});

test('splitAssign: no parts is one uncategorised slice', () => {
  assert.deepEqual(splitAssign(-4000, []), [{ categoryId: null, cents: -4000 }]);
});

test('splitAssign: the null part takes the rest, explicit parts first', () => {
  assert.deepEqual(splitAssign(-4000, [{ id: 1, categoryId: 10, amountCents: null }, { id: 2, categoryId: 11, amountCents: 1500 }]),
    [{ categoryId: 11, cents: -1500 }, { categoryId: 10, cents: -2500 }]);
});

test('splitAssign: explicit parts are clipped to the counted amount, in id order', () => {
  assert.deepEqual(splitAssign(-4000, [{ id: 2, categoryId: 11, amountCents: 3000 }, { id: 1, categoryId: 10, amountCents: 3000 }]),
    [{ categoryId: 10, cents: -3000 }, { categoryId: 11, cents: -1000 }]);
});

test('splitAssign: a leftover with no null part is uncategorised; income keeps its sign', () => {
  assert.deepEqual(splitAssign(5000, [{ id: 1, categoryId: 10, amountCents: 2000 }]), [{ categoryId: 10, cents: 2000 }, { categoryId: null, cents: 3000 }]);
});

test('sliceRows: slices sum to the counted amount and carry the source', () => {
  const rows = budgetRows([t(1, -4000), t(2, -900)], [], 'all');
  const s = sliceRows(rows, [{ id: 1, txnId: 1, categoryId: 10, amountCents: 1000, source: 'user' }, { id: 2, txnId: 1, categoryId: 11, amountCents: null, source: 'rule' }]);
  assert.deepEqual(s.map(x => [x.txnId, x.categoryId, x.cents, x.source]), [[1, 10, -1000, 'user'], [1, 11, -3000, 'rule'], [2, null, -900, null]]);
});

test('fits: an income category takes only money in', () => {
  assert.equal(fits('income', 100), true);
  assert.equal(fits('income', -100), false);
  assert.equal(fits('spending', -100), true);
});
