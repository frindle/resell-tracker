import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openOrderShortfalls, openDepositShortfalls, type PayoutLink } from './books/payoutReview.ts';
import { depositGraceOver } from './depositGrace.ts';

const pay = (txnId: number, refId: number, amountCents: number, note?: string): PayoutLink => ({ txnId, kind: 'payout', refId, amountCents, note });
const A = 1, B = 2, C = 3, D = 4, E = 5, F = 6;
const owed = new Map([[A, 252400], [B, 189300], [C, 189300], [D, 31800], [E, 89494], [F, 89998]]);
const links: PayoutLink[] = [
  // 1. BFMR: deposit 10 covers three orders and carries stale short= notes; deposit 11 later tops up B and C
  pay(10, A, 189300, 'short=63100'), pay(10, B, 126200, 'short=63100'), pay(10, C, 63100, 'short=63100'),
  pay(11, B, 63100), pay(11, C, 126200),
  // 2. CardCenter: a later deposit covers what the first left
  pay(12, D, 15800, 'short=16000'), pay(13, D, 16000),
  // 3. BuyingGroup, owed is the group-paid figure; the 5 cent bonus links are another kind and never load here
  pay(14, E, 9700, 'short=79794'), pay(15, E, 19800, 'short=59994'), pay(16, E, 29997, 'short=29997'), pay(17, E, 29997),
  // 4. BuyingGroup: one deposit, a real gap
  pay(18, F, 45004, 'short=44994'),
];

test('shortfall is per order across all deposits: only A and F are open', () => {
  assert.deepEqual([...openOrderShortfalls(links, owed)], [[A, 63100], [F, 44994]]);
});

test('a deposit lists only orders still short, each short attributed once', () => {
  const d = openDepositShortfalls(links, owed);
  assert.deepEqual(d, [
    { txnId: 10, shortCents: 63100, orders: [{ orderId: A, shortCents: 63100 }] },
    { txnId: 18, shortCents: 44994, orders: [{ orderId: F, shortCents: 44994 }] },
  ]);
  assert.equal(d.reduce((s, x) => s + x.shortCents, 0), 63100 + 44994);
});

test('stored short= notes decide nothing: the same links without notes give the same answer', () => {
  const plain = links.map(l => ({ ...l, note: null }));
  assert.deepEqual(openDepositShortfalls(plain, owed), openDepositShortfalls(links, owed));
});

test('a deposit with a choice is not listed again; a later deposit reopens it; fee clears it; more coming stays open per order', () => {
  const more: PayoutLink = { txnId: 10, kind: 'payout_shortfall', refId: A, amountCents: 63100, note: 'shortfall:more' };
  assert.deepEqual(openDepositShortfalls([...links, more], owed).map(d => d.txnId), [18]);
  assert.equal(openOrderShortfalls([...links, more], owed).get(A), 63100);
  assert.deepEqual(openDepositShortfalls([...links, more, pay(19, A, 1000)], owed).map(d => [d.txnId, d.shortCents]), [[18, 44994], [19, 62100]]);
  const fee: PayoutLink = { ...more, note: 'shortfall:fee' };
  assert.equal(openOrderShortfalls([...links, fee], owed).has(A), false);
});

test('rounding: 5 cents or less is not short; an order with no deposit is not a shortfall', () => {
  assert.equal(openOrderShortfalls([pay(1, 9, 9995)], new Map([[9, 10000]])).has(9), false);
  assert.equal(openOrderShortfalls([pay(1, 9, 9994)], new Map([[9, 10000]])).get(9), 6);
  assert.equal(openOrderShortfalls([], new Map([[9, 10000]])).size, 0);
});

test('grace pending orders are left out of the deposit list', () => {
  assert.deepEqual(openDepositShortfalls(links, owed, { exclude: new Set([F]) }).map(d => d.txnId), [10]);
});

// Winter dates, so America/Los_Angeles is UTC-8: 2027-01-15 is a Friday.
const la = (iso: string) => new Date(`${iso}-08:00`);
test('deposit grace: 48 weekday hours after the group paid', () => {
  const fri = la('2027-01-15T17:00:00');
  assert.equal(depositGraceOver(fri, la('2027-01-18T17:00:00')), false); // Monday 17:00: 24 weekday hours
  assert.equal(depositGraceOver(fri, la('2027-01-19T16:59:00')), false);
  assert.equal(depositGraceOver(fri, la('2027-01-19T17:01:00')), true);  // Tuesday 17:01
  const wed = la('2027-01-20T09:00:00');
  assert.equal(depositGraceOver(wed, la('2027-01-22T08:59:00')), false);
  assert.equal(depositGraceOver(wed, la('2027-01-22T09:01:00')), true);  // Friday 09:01
  const sat = la('2027-01-16T12:00:00');
  assert.equal(depositGraceOver(sat, la('2027-01-19T23:59:00')), false);
  assert.equal(depositGraceOver(sat, la('2027-01-20T00:00:00')), true);  // Wednesday 00:00
});

test('deposit grace: a paid day alone counts from its end; no paid time or an old one has no wait', () => {
  assert.equal(depositGraceOver('2027-01-13', la('2027-01-15T23:59:00')), false); // Wednesday paid
  assert.equal(depositGraceOver('2027-01-13', la('2027-01-16T00:00:00')), true);
  assert.equal(depositGraceOver(null, la('2027-01-13T00:00:00')), true);
  assert.equal(depositGraceOver('not-a-day', la('2027-01-13T00:00:00')), true); // a bad stored day never throws
  assert.equal(depositGraceOver(la('2026-11-01T00:00:00'), la('2027-01-13T00:00:00')), true);
});

test('a short order outside the grace is still reported (case 4)', () => {
  const paid = la('2027-01-04T09:00:00'), now = la('2027-01-15T09:00:00');
  assert.equal(depositGraceOver(paid, now), true);
  assert.equal(openOrderShortfalls(links, owed).get(F), 44994);
});
