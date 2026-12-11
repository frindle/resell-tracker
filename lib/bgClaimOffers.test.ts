// Offer filter for the claim note: made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimsForOrder, type ClaimView } from './bgClaimOffers.ts';

const c = (paymentId: string, over: Partial<ClaimView> = {}): ClaimView => ({
  paymentId, amountCents: 39800, paidDate: '2027-02-10', status: 'unmatched', orderId: null, via: null, candidates: [], unlinkedOrders: [], ...over,
});

test('the same order shows its matched claim and a second claim offer together', () => {
  const r = claimsForOrder([c('A', { status: 'matched', orderId: 1 }), c('B', { status: 'suggested', orderId: 1 })], 1);
  assert.deepEqual(r.matched.map(x => x.paymentId), ['A']);
  assert.deepEqual(r.offers.map(x => x.paymentId), ['B']);
});

test('a claim matched to another order is neither shown nor offered here', () => {
  const r = claimsForOrder([c('A', { status: 'matched', orderId: 2 })], 1);
  assert.deepEqual([r.matched.length, r.offers.length], [0, 0]);
});

test('an unlinked payment is offered on any order except those it was unlinked from', () => {
  const p = c('U', { via: 'unlinked', unlinkedOrders: [1] });
  assert.deepEqual(claimsForOrder([p], 1).offers, []);
  assert.deepEqual(claimsForOrder([p], 2).offers.map(x => x.paymentId), ['U']);
  assert.deepEqual(claimsForOrder([p], 3).offers.map(x => x.paymentId), ['U']);
});

test('a plain unmatched payment is offered only on its candidates', () => {
  const p = c('X', { candidates: [5, 6] });
  assert.equal(claimsForOrder([p], 5).offers.length, 1);
  assert.equal(claimsForOrder([p], 7).offers.length, 0);
});
