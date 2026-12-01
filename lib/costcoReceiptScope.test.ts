import test from 'node:test';
import assert from 'node:assert/strict';
import { linkedReceiptWhere, receiptDayRange } from './costcoReceiptScope.ts';

test('linkedReceiptWhere scopes linked receipts to the signed-in user', () => {
  assert.deepEqual(linkedReceiptWhere(7), { orderId: { not: null }, order: { is: { userId: 7 } } });
});

test('linkedReceiptWhere with no session only reaches unowned orders, never another user', () => {
  assert.deepEqual(linkedReceiptWhere(null), { orderId: { not: null }, order: { is: { userId: null } } });
});

test('receiptDayRange covers the whole UTC day', () => {
  const r = receiptDayRange('2026-03-05');
  assert.equal(r?.start.toISOString(), '2026-03-05T00:00:00.000Z');
  assert.equal(r?.end.toISOString(), '2026-03-05T23:59:59.999Z');
});

test('receiptDayRange returns null for an empty or invalid date instead of an Invalid Date', () => {
  assert.equal(receiptDayRange(''), null);
  assert.equal(receiptDayRange(undefined), null);
  assert.equal(receiptDayRange('not-a-date'), null);
  assert.equal(receiptDayRange('2026-13-45'), null);
});
