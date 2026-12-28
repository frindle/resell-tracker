import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prevMonth, daysInMonth, dayOfMonth, diffDays, addMonthsClamped, monthsBetween } from './dates.ts';

test('month steps cross the year', () => {
  assert.equal(prevMonth('2027-01'), '2026-12');
  assert.equal(prevMonth('2026-11'), '2026-10');
});

test('days in a month, leap years included', () => {
  assert.equal(daysInMonth('2026-02'), 28);
  assert.equal(daysInMonth('2028-02'), 29);
  assert.equal(daysInMonth('2026-11'), 30);
  assert.equal(dayOfMonth('2026-11-09'), 9);
});

test('diffDays is b minus a', () => {
  assert.equal(diffDays('2026-11-01', '2026-11-10'), 9);
  assert.equal(diffDays('2026-12-31', '2027-01-01'), 1);
  assert.equal(diffDays('2026-11-10', '2026-11-01'), -9);
});

test('addMonthsClamped keeps the day when it can and clamps when it cannot', () => {
  assert.equal(addMonthsClamped('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonthsClamped('2026-11-15', 3), '2027-02-15');
  assert.equal(addMonthsClamped('2026-03-31', -1), '2026-02-28');
});

test('monthsBetween lists both ends, empty when reversed', () => {
  assert.deepEqual(monthsBetween('2026-11', '2027-02'), ['2026-11', '2026-12', '2027-01', '2027-02']);
  assert.deepEqual(monthsBetween('2026-11', '2026-11'), ['2026-11']);
  assert.deepEqual(monthsBetween('2026-12', '2026-11'), []);
});
