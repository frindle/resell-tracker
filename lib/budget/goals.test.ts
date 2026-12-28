// goals.ts, on made-up numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { goalProgress } from './goals.ts';

const g = { targetCents: 100000, manualCents: 5000, dueDate: '2027-05-27' };

test('progress from an account balance, with what is needed per month', () => {
  assert.deepEqual(goalProgress(g, 40000, '2026-12-27'), { currentCents: 40000, pct: 40, remainingCents: 60000, neededPerMonthCents: 12000, reached: false });
});

test('reached, no due date, overdue, no account, a negative balance', () => {
  assert.deepEqual(goalProgress(g, 100000, '2026-12-27'), { currentCents: 100000, pct: 100, remainingCents: 0, neededPerMonthCents: null, reached: true });
  assert.equal(goalProgress({ ...g, dueDate: null }, 40000, '2026-12-27').neededPerMonthCents, null);
  assert.equal(goalProgress({ ...g, dueDate: '2026-12-01' }, 40000, '2026-12-27').neededPerMonthCents, 60000);
  assert.deepEqual(goalProgress(g, null, '2026-12-27').currentCents, 5000);
  assert.equal(goalProgress(g, -300, '2026-12-27').currentCents, 0);
  assert.equal(goalProgress(g, 250000, '2026-12-27').pct, 100);
});
