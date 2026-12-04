import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatReconcileSummary } from './reconcileSummary.ts';

const z = { posted: 0, reversed: 0, errors: [] as string[] };

test('all zeros names the go-live date', () => {
  assert.equal(formatReconcileSummary({ orders: z, costs: z, bank: z }, '2027-01-01'), 'Nothing to post yet: books start 2027-01-01');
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
