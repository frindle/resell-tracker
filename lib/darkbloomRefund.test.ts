import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitRefunds, buildIncome, incomeRef, type RefundReturn } from './darkbloomRefund.ts';

const ret = (o: Partial<RefundReturn> = {}): RefundReturn => ({ id: 1, status: 'refunded', refundAmount: 20.58, refundedDay: '2026-11-25', createdDay: '2026-11-22', ...o });

test('a full refund in the purchase tax year takes the whole charge off, with no income', () => {
  assert.deepEqual(splitRefunds('2026-11-20', 2058, [ret()]), { netCents: 2058, incomes: [] });
});

test('a partial refund in the purchase tax year reduces the cost by that much', () => {
  assert.deepEqual(splitRefunds('2026-11-20', 2058, [ret({ refundAmount: 5 })]), { netCents: 500, incomes: [] });
});

test('a refund in a later month of the same tax year still reduces the cost, not income', () => {
  assert.deepEqual(splitRefunds('2026-11-20', 2058, [ret({ refundedDay: '2026-12-02' })]), { netCents: 2058, incomes: [] });
});

test('a refund in a later tax year is income and leaves the cost alone', () => {
  const r = splitRefunds('2026-11-20', 2058, [ret({ refundedDay: '2027-01-02' })]);
  assert.deepEqual(r, { netCents: 0, incomes: [{ returnId: 1, cents: 2058, day: '2027-01-02' }] });
});

test('a hardware refund always reduces the basis, even in a later tax year', () => {
  const r = splitRefunds('2026-12-20', 399900, [ret({ refundAmount: 3999, refundedDay: '2027-01-08' })], 'hardware');
  assert.deepEqual(r, { netCents: 399900, incomes: [] });
  assert.equal(splitRefunds('2026-12-20', 399900, [ret({ refundAmount: 3999, refundedDay: '2027-01-08' })], 'supplies').incomes.length, 1);
});

test('two refunds split by tax year; the reduction never goes past the charge', () => {
  const r = splitRefunds('2026-11-20', 2058, [ret({ id: 1, refundAmount: 10 }), ret({ id: 2, refundAmount: 99, refundedDay: '2026-12-29' }), ret({ id: 3, refundAmount: 3, refundedDay: '2027-01-04' })]);
  assert.equal(r.netCents, 2058);
  assert.deepEqual(r.incomes, [{ returnId: 3, cents: 300, day: '2027-01-04' }]);
});

test('returns that are not refunded, or have no amount, count for nothing', () => {
  assert.deepEqual(splitRefunds('2026-11-20', 2058, [ret({ status: 'requested' }), ret({ id: 2, refundAmount: null }), ret({ id: 3, refundAmount: 0 })]), { netCents: 0, incomes: [] });
});

test('a refund with no recorded day falls back to the day the return was created', () => {
  assert.equal(splitRefunds('2026-11-20', 2058, [ret({ refundedDay: null, createdDay: '2027-01-03' })]).incomes.length, 1);
});

test('the income entry is a receipt with a stable ref, so posting twice is one entry', () => {
  const i = { returnId: 9, cents: 1234, day: '2026-12-02' };
  const e = buildIncome({ id: 7, platform: 'Amazon', orderNumber: '000-0000000-0000000', darkbloomCategory: 'supplies' }, i, 'supplies');
  assert.equal(e.kind, 'receipt');
  assert.equal(e.amount_cents, 1234);
  assert.equal(e.date, '2026-12-02');
  assert.equal(e.ref, 'resell:refund:9:1234');
  assert.equal(incomeRef(i), e.ref);
  assert.deepEqual(buildIncome({ id: 7, platform: 'Amazon', orderNumber: '000-0000000-0000000', darkbloomCategory: 'supplies' }, i, 'supplies'), e);
});
