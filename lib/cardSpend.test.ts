import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overSince, spendDay, spendPeriodStart } from './cardSpend.ts';

const order = { orderDate: new Date('2026-12-20T01:42:00Z'), shippedAt: null, trackingNumbers: null, expectedDeliveryEnd: null };
const today = '2027-01-01';

test('an order counts in the year it is charged, not the year it was placed', () => {
  assert.equal(spendDay(order, '2027-01-08', '2027-01-09'), '2027-01-08');
  assert.equal(spendDay({ ...order, shippedAt: new Date('2027-01-08T20:00:00Z') }, '2026-12-30', today), '2026-12-30', 'the charge beats the shipping date');
});

test('without a linked charge: the shipping day, then today while it is still due, then the order day in Los Angeles', () => {
  const due = { ...order, expectedDeliveryEnd: new Date('2027-01-26T00:00:00Z') };
  assert.equal(spendDay({ ...due, shippedAt: new Date('2026-12-31T20:00:00Z') }, undefined, today), '2026-12-31');
  assert.equal(spendDay(due, undefined, today), today);
  assert.equal(spendDay({ ...due, trackingNumbers: 'MADEUP1' }, undefined, today), '2026-12-19');
  assert.equal(spendDay({ ...due, expectedDeliveryEnd: new Date('2026-12-28T00:00:00Z') }, undefined, today), '2026-12-19');
  assert.equal(spendDay(order, undefined, today), '2026-12-19');
});

test('the spend year starts on January 1, or on the last cardmember reset', () => {
  assert.equal(spendPeriodStart({ spendYearType: 'calendar', spendYearResetMMDD: null }, today), '2027-01-01');
  assert.equal(spendPeriodStart({ spendYearType: 'cardmember', spendYearResetMMDD: '3/5' }, today), '2026-03-05');
  assert.equal(spendPeriodStart({ spendYearType: 'cardmember', spendYearResetMMDD: '3/5' }, '2027-03-05'), '2027-03-05');
  assert.equal(spendPeriodStart({ spendYearType: 'cardmember', spendYearResetMMDD: null }, today), '2027-01-01');
});

test('a limit is passed on the day the running total goes over it, and a refund can undo that', () => {
  const e = (day: string, cents: number) => ({ day, cents });
  assert.equal(overSince([e('2027-03-02', 60), e('2027-02-01', 50)], 100), '2027-03-02');
  assert.equal(overSince([e('2027-02-01', 50), e('2027-03-02', 50)], 100), null, 'exactly the limit is not over it');
  assert.equal(overSince([e('2027-02-01', 150), e('2027-03-02', -60)], 100), null);
  assert.equal(overSince([e('2027-02-01', 150), e('2027-03-02', -60), e('2027-04-01', 20)], 100), '2027-04-01');
});
