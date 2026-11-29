import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paidMismatches } from './paidCheck.ts';
import type { MatchGroupPayment } from '../match.ts';

const TODAY = '2026-11-28';
const pay = (id: number, paidDay: string, orders: { orderId: number; cents: number }[], group = 'grp'): MatchGroupPayment => ({
  id, group, buyerId: null, buyerName: null, paidDay, amountCents: orders.reduce((a, o) => a + o.cents, 0), orders,
});

test('equal sums are not reported', () => {
  assert.deepEqual(paidMismatches([pay(1, '2026-11-20', [{ orderId: 1, cents: 5000 }])], [{ orderId: 1, paidCents: 5000 }], TODAY), []);
});

test('an order paid by two payments is summed', () => {
  const ps = [pay(1, '2026-11-10', [{ orderId: 1, cents: 3000 }]), pay(2, '2026-11-20', [{ orderId: 1, cents: 2000 }])];
  assert.deepEqual(paidMismatches(ps, [{ orderId: 1, paidCents: 5000 }], TODAY), []);
  const r = paidMismatches(ps, [{ orderId: 1, paidCents: 4000 }], TODAY);
  assert.equal(r[0].groupCents, 5000);
  assert.equal(r[0].diffCents, 1000);
  assert.equal(r[0].payments.length, 2);
});

test('a short pay is reported with a negative diff', () => {
  const r = paidMismatches([pay(1, '2026-11-20', [{ orderId: 7, cents: 4500 }])], [{ orderId: 7, paidCents: 5000 }], TODAY);
  assert.deepEqual(r, [{ orderId: 7, trackerCents: 5000, groupCents: 4500, diffCents: -500, payments: [{ group: 'grp', paidDay: '2026-11-20', cents: 4500 }] }]);
});

test('an over-pay is reported', () => {
  const r = paidMismatches([pay(1, '2026-11-20', [{ orderId: 7, cents: 5600 }])], [{ orderId: 7, paidCents: 5000 }], TODAY);
  assert.equal(r[0].diffCents, 600);
});

test('a ledger order missing from orders has trackerCents null', () => {
  const r = paidMismatches([pay(1, '2026-11-20', [{ orderId: 9, cents: 1200 }])], [], TODAY);
  assert.equal(r.length, 1);
  assert.equal(r[0].trackerCents, null);
  assert.equal(r[0].groupCents, 1200);
  assert.equal(r[0].diffCents, 1200);
});

test('a payment older than 199 days is ignored', () => {
  assert.deepEqual(paidMismatches([pay(1, '2026-05-01', [{ orderId: 1, cents: 100 }])], [{ orderId: 1, paidCents: 200 }], TODAY), []);
  // day 199 back is still inside
  assert.equal(paidMismatches([pay(1, '2026-05-13', [{ orderId: 1, cents: 100 }])], [{ orderId: 1, paidCents: 200 }], TODAY).length, 1);
});

test('a total-only payment is ignored', () => {
  assert.deepEqual(paidMismatches([pay(1, '2026-11-20', [])], [{ orderId: 1, paidCents: 200 }], TODAY), []);
});

test('sorted by |diff| desc, then orderId', () => {
  const ps = [pay(1, '2026-11-20', [{ orderId: 5, cents: 900 }, { orderId: 3, cents: 1100 }, { orderId: 4, cents: 1100 }, { orderId: 2, cents: 400 }])];
  const os = [{ orderId: 5, paidCents: 1000 }, { orderId: 3, paidCents: 1000 }, { orderId: 4, paidCents: 1000 }, { orderId: 2, paidCents: 1000 }];
  assert.deepEqual(paidMismatches(ps, os, TODAY).map(r => r.orderId), [2, 3, 4, 5]);
});
