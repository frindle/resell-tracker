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

test('a payment dated after today is scheduled, not paid, and is ignored', () => {
  assert.deepEqual(paidMismatches([pay(1, '2026-12-11', [{ orderId: 1, cents: 4400 }])], [], TODAY), []);
  assert.equal(paidMismatches([pay(1, TODAY, [{ orderId: 1, cents: 4400 }])], [], TODAY).length, 1);
});

test("BFMR's two-day batches are ignored, its single days are not", () => {
  const one = { ...pay(-1, '2026-11-20', [{ orderId: 1, cents: 2190 }], 'bfmr'), ref: 'bfmr:2026-11-20' };
  const two = { ...pay(-2, '2026-11-21', [{ orderId: 1, cents: 2190 }], 'bfmr'), ref: 'bfmr:2026-11-20+2026-11-21' };
  assert.deepEqual(paidMismatches([one, two], [{ orderId: 1, paidCents: 2190 }], TODAY), []);
  assert.equal(paidMismatches([one, two], [{ orderId: 1, paidCents: 2000 }], TODAY)[0].groupCents, 2190);
});

test("BG's 5 cent tracking rewards are not a mismatch", () => {
  const bg = (cents: number) => [pay(1, '2026-11-20', [{ orderId: 1, cents }], 'bg')];
  assert.deepEqual(paidMismatches(bg(87605), [{ orderId: 1, paidCents: 87600 }], TODAY), []);
  assert.deepEqual(paidMismatches(bg(87610), [{ orderId: 1, paidCents: 87600 }], TODAY), []);
  // not a reward: under, not a multiple of 5, over 50 cents, or another group
  assert.equal(paidMismatches(bg(87595), [{ orderId: 1, paidCents: 87600 }], TODAY).length, 1);
  assert.equal(paidMismatches(bg(87603), [{ orderId: 1, paidCents: 87600 }], TODAY).length, 1);
  assert.equal(paidMismatches(bg(87655), [{ orderId: 1, paidCents: 87600 }], TODAY).length, 1);
  assert.equal(paidMismatches([pay(1, '2026-11-20', [{ orderId: 1, cents: 87605 }])], [{ orderId: 1, paidCents: 87600 }], TODAY).length, 1);
  // a BG-paid order the tracker does not count as paid is still reported
  assert.equal(paidMismatches(bg(5), [], TODAY).length, 1);
});

test('an under-paid order is not reported when a same-group total-only payment after its last payment covers the gap', () => {
  const order = [{ orderId: 1, paidCents: 5000 }];
  const attributed = pay(1, '2026-11-10', [{ orderId: 1, cents: 3000 }], 'bg');
  const totalOnly = (day: string, cents: number, group = 'bg'): MatchGroupPayment => ({ id: 2, group, buyerId: null, buyerName: null, paidDay: day, amountCents: cents, orders: [] });
  assert.deepEqual(paidMismatches([attributed, totalOnly('2026-11-15', 2000)], order, TODAY), []);
  assert.equal(paidMismatches([attributed, totalOnly('2026-11-15', 1500)], order, TODAY).length, 1); // too small
  assert.equal(paidMismatches([attributed, totalOnly('2026-11-05', 2000)], order, TODAY).length, 1); // before the last payment
  assert.equal(paidMismatches([attributed, totalOnly('2026-11-15', 2000, 'other')], order, TODAY).length, 1); // another group
});

test('a total-only payment is used up: it excuses orders only while its amount lasts', () => {
  const orders = [{ orderId: 1, paidCents: 5000 }, { orderId: 2, paidCents: 5000 }];
  const ps = [pay(1, '2026-11-10', [{ orderId: 1, cents: 3000 }], 'bg'), pay(2, '2026-11-10', [{ orderId: 2, cents: 3000 }], 'bg'),
    { id: 3, group: 'bg', buyerId: null, buyerName: null, paidDay: '2026-11-15', amountCents: 2000, orders: [] } as MatchGroupPayment];
  assert.deepEqual(paidMismatches(ps, orders, TODAY).map(m => m.orderId), [2]); // 2000 covers order 1's gap only
});
