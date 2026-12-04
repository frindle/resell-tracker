// Unit tests for lib/bfmrRecordRaise.ts. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordRaise, emailCentsByOrder, isReservationRef, paidCentsByOrder, heldByBox, RECORD_RAISE_MAX } from './bfmrRecordRaise.ts';

test('an email paying a little more becomes the paid amount', () => {
  assert.equal(recordRaise(100000, 100730), 100730);
  assert.equal(recordRaise(100000, 100001), 100001);
});

test('the cap is inclusive and anything past it is left alone', () => {
  assert.equal(RECORD_RAISE_MAX, 0.05);
  assert.equal(recordRaise(100000, 105000), 105000);
  assert.equal(recordRaise(100000, 105001), null);
  assert.equal(recordRaise(100000, 200000), null, 'the same email recorded twice is not a bonus');
});

test('an email paying the same or less, or no email, changes nothing', () => {
  assert.equal(recordRaise(100000, 100000), null);
  assert.equal(recordRaise(100000, 99000), null);
  assert.equal(recordRaise(100000, undefined), null);
});

test('no paid amount, no raise', () => {
  assert.equal(recordRaise(0, 500), null);
  assert.equal(recordRaise(-100, 500), null);
});

test('reservation-built payments are not emails', () => {
  assert.equal(isReservationRef('bfmr-2026-10-19'), true);
  assert.equal(isReservationRef('PAY12345'), false);
  assert.equal(isReservationRef('bfmr-2026-10-19x'), false);
  assert.equal(isReservationRef('email-bfmr-2026-10-19'), false);
});

test('cents are summed per order over emails only', () => {
  const d = '2026-10-19';
  const m = emailCentsByOrder([
    { orderId: 1, amountCents: 5000, externalRef: 'PAYA', paidDate: d },
    { orderId: 1, amountCents: 2500, externalRef: 'PAYB', paidDate: d },
    { orderId: 1, amountCents: 9999, externalRef: 'bfmr-2026-10-19', paidDate: d },
    { orderId: 2, amountCents: 700, externalRef: 'bfmr-2026-10-20', paidDate: '2026-10-20' },
    { orderId: 3, amountCents: 1200, externalRef: 'PAYA', paidDate: d },
  ]);
  assert.deepEqual([...m].sort((a, b) => a[0] - b[0]), [[1, 7500], [3, 1200]]);
});

test('one email stored under two refs counts once; the same cents another day is another payment', () => {
  const m = emailCentsByOrder([
    { orderId: 1, amountCents: 100000, externalRef: 'PAYLEGB', paidDate: '2026-10-19' },
    { orderId: 1, amountCents: 3000, externalRef: 'PAYLEGA', paidDate: '2026-10-19' },
    { orderId: 1, amountCents: 3000, externalRef: 'email-2026-10-19-3000-abc', paidDate: '2026-10-19' },
    { orderId: 2, amountCents: 3000, externalRef: 'PAYX', paidDate: '2026-10-19' },
    { orderId: 2, amountCents: 3000, externalRef: 'PAYY', paidDate: '2026-10-26' },
  ]);
  assert.deepEqual([...m].sort((a, b) => a[0] - b[0]), [[1, 103000], [2, 6000]]);
});

test('the email wins over the reservations; reservations fill orders with no email; scope filters both', () => {
  const email = new Map([[1, 10100], [2, 20200]]);
  const res = new Map([[2, 20300], [3, 30300]]);
  assert.deepEqual([...paidCentsByOrder(email, res)].sort((a, b) => a[0] - b[0]), [[1, 10100], [2, 20200], [3, 30300]]);
  assert.deepEqual([...paidCentsByOrder(email, res, new Set([3]))], [[3, 30300]]);
  assert.deepEqual([...paidCentsByOrder(new Map(), res, null)].sort((a, b) => a[0] - b[0]), [[2, 20300], [3, 30300]]);
  assert.equal(paidCentsByOrder(new Map(), new Map()).size, 0);
});

test('a package with one order split below its paid amount, or one not comparable, holds back all its orders', () => {
  const res = new Map([[1, 60000], [2, 40000], [3, 50500], [4, 50500], [5, 30000], [7, 10100]]);
  const tracker = new Map<number, number | null>([[1, 59000], [2, 41000], [3, 50000], [4, 50000], [5, 30000], [6, 20000], [7, null], [8, 10000]]);
  assert.deepEqual([...heldByBox([[1, 2], [3, 4]], res, tracker)].sort(), [1, 2], 'one up and one down: both held');
  assert.deepEqual([...heldByBox([[3, 4, 5]], res, tracker)], [], 'up and level: none held');
  assert.deepEqual([...heldByBox([[3, 6]], res, tracker)].sort(), [3, 6], 'no reservation amount for 6');
  assert.deepEqual([...heldByBox([[3, 7]], res, tracker)].sort(), [3, 7], 'no tracker paid amount for 7');
  assert.deepEqual([...heldByBox([], res, tracker)], []);
});
