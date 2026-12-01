import test from 'node:test';
import assert from 'node:assert/strict';
import { windowStartDate, windowStartIso } from './dateWindow.ts';

const local = (d: Date | null) => d && `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${d.getMinutes()}`;

test('3m window on Nov 30 starts at local midnight Aug 30 so an Aug 30 order is kept (finding 57)', () => {
  assert.equal(local(windowStartDate('3m', new Date(2026, 10, 30, 15, 0))), '2026-8-30 0:0');
});

test('6m window on Aug 31 clamps to Feb 28 instead of rolling into March', () => {
  assert.equal(local(windowStartDate('6m', new Date(2026, 7, 31, 9, 0))), '2026-2-28 0:0');
});

test('1y window and month window', () => {
  assert.equal(local(windowStartDate('1y', new Date(2028, 1, 29, 9, 0))), '2027-2-28 0:0');
  assert.equal(local(windowStartDate('month', new Date(2026, 10, 30, 9, 0))), '2026-11-1 0:0');
  assert.equal(windowStartDate('all'), null);
  assert.equal(windowStartIso('all'), undefined);
});
