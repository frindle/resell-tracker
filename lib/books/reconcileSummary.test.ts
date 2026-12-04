import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatReconcileSummary, distinctOrders } from './reconcileSummary.ts';

const z = { posted: 0, reversed: 0, errors: [] as string[] };

test('all zeros names the go-live date', () => {
  assert.equal(formatReconcileSummary({ orders: z, costs: z, bank: z }, '2027-01-01', '2026-12-04'), 'Nothing to post yet: books start 2027-01-01');
  assert.equal(formatReconcileSummary({ orders: z, costs: z, bank: z }), 'Nothing to post: books are up to date');
});

test('counts and first error', () => {
  assert.equal(
    formatReconcileSummary({ orders: { ...z, posted: 3, reversed: 1 }, costs: z, bank: { ...z, posted: 2, errors: ['bank:9: boom', 'x'] } }, '2027-01-01'),
    'Posted 3 orders, 0 costs, 2 bank rows · reversed 1 · 2 errors: bank:9: boom',
  );
});

test('single error is singular', () => {
  assert.equal(formatReconcileSummary({ costs: { ...z, errors: ['e'] } }), 'Posted 0 orders, 0 costs, 0 bank rows · reversed 0 · 1 error: e');
});

test('go-live in the past or today is up to date, not "books start"', () => {
  const r = { orders: z, costs: z, bank: z };
  assert.equal(formatReconcileSummary(r, '2027-01-01', '2027-03-05'), 'Nothing to post: books are up to date');
  assert.equal(formatReconcileSummary(r, '2027-01-01', '2027-01-01'), 'Nothing to post: books are up to date');
});

test('one order posting three entries counts as one order', () => {
  const keys = ['order:5:purchase', 'order:5:sale', 'order:5:paid'];
  assert.equal(distinctOrders(keys), 1);
  assert.equal(
    formatReconcileSummary({ orders: { ...z, posted: 3, postedKeys: keys }, costs: z, bank: z }),
    'Posted 1 order (3 entries), 0 costs, 0 bank rows · reversed 0',
  );
  assert.equal(
    formatReconcileSummary({ orders: { ...z, posted: 3, postedKeys: ['order:5:purchase', 'order:6:purchase', 'order:6:paid'] }, costs: z, bank: z }),
    'Posted 2 orders (3 entries), 0 costs, 0 bank rows · reversed 0',
  );
});
