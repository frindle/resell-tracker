// Claim payment matcher: made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchClaim, matchAll, type ClaimOrder, type ClaimPayment } from './bgClaims.ts';

const order = (id: number, over: Partial<ClaimOrder> = {}): ClaimOrder => ({
  id, bgClaimId: null, trackingNumbers: null, expectedCents: 39800, paidCents: null, claimPaid: false,
  lost: false, overdueAt: '2027-02-01', orderDate: '2027-01-10', ...over,
});
const pay = (paymentId: string, over: Partial<ClaimPayment> = {}): ClaimPayment => ({
  paymentId, type: 'CLAIM', amountCents: 39800, paidDate: '2027-02-10', raw: {}, ...over,
});

test('exact match by claim id', () => {
  const r = matchClaim(pay('P-1', { raw: { claim_id: 'CL-ABC-1234' } }), [order(1, { bgClaimId: 'cl-abc-1234', expectedCents: 1 }), order(2)]);
  assert.deepEqual([r.status, r.orderId, r.via], ['matched', 1, 'claim-id']);
});

test('exact match by tracking number, even when the amount differs', () => {
  const r = matchClaim(pay('P-2', { amountCents: 100, raw: { note: 'lost package 1Z999AA10123456784' } }), [order(1, { trackingNumbers: 'TBA000111222, 1Z999AA10123456784' }), order(2)]);
  assert.deepEqual([r.status, r.orderId, r.via], ['matched', 1, 'tracking']);
});

test('exact match through a receipt that resolves to one order', () => {
  const r = matchClaim(pay('P-3', { raw: { reference: 'RCPT-77001' } }), [order(5), order(6)], new Map([['RCPT-77001', 6]]));
  assert.deepEqual([r.status, r.orderId, r.via], ['matched', 6, 'receipt']);
});

test('amount only gives a suggestion, never a match', () => {
  const r = matchClaim(pay('P-4'), [order(1), order(2, { expectedCents: 5000 })]);
  assert.deepEqual([r.status, r.orderId, r.via], ['suggested', 1, 'amount']);
});

test('amount within a cent suggests; outside 30 days, paid in full, or not lost/overdue does not', () => {
  assert.equal(matchClaim(pay('P-5', { amountCents: 39801 }), [order(1)]).status, 'suggested');
  assert.equal(matchClaim(pay('P-5', { paidDate: '2027-04-01' }), [order(1)]).status, 'unmatched');
  assert.equal(matchClaim(pay('P-5', { paidDate: '2027-01-20' }), [order(1)]).status, 'unmatched'); // before it was flagged
  assert.equal(matchClaim(pay('P-5'), [order(1, { paidCents: 39800 })]).status, 'unmatched');
  assert.equal(matchClaim(pay('P-5'), [order(1, { overdueAt: null, lost: false })]).status, 'unmatched');
  assert.equal(matchClaim(pay('P-5'), [order(1, { claimPaid: true })]).status, 'unmatched');
});

test('two same-amount orders are ambiguous: no order set, both listed', () => {
  const r = matchClaim(pay('P-6'), [order(1), order(2)]);
  assert.deepEqual([r.status, r.orderId, r.candidates], ['unmatched', null, [1, 2]]);
  const all = matchAll([pay('P-6'), pay('P-7')], [order(1), order(2)]);
  assert.equal(all.get('P-6')?.status, 'unmatched');
  assert.equal(all.get('P-7')?.status, 'unmatched');
});

test('normal payments are untouched', () => {
  const normal = pay('P-8', { type: 'ACH', raw: { memo: 'Auto request', pay_to: 'Test Buyer' } });
  const r = matchClaim(normal, [order(1, { trackingNumbers: 'TBA000111222' })]);
  assert.deepEqual([r.status, r.orderId, r.candidates], ['unmatched', null, []]);
  // a normal payment that names a tracking number is still not looked at
  assert.equal(matchClaim({ ...normal, raw: { memo: 'TBA000111222' } }, [order(1, { trackingNumbers: 'TBA000111222' })]).status, 'unmatched');
});

test('a payment no receipt explains is a candidate even when not typed as a claim', () => {
  const r = matchClaim(pay('P-9', { type: 'ACH', unassigned: true }), [order(1)]);
  assert.equal(r.status, 'suggested');
});

test('two payments never take one order by exact match', () => {
  const o = [order(1, { trackingNumbers: 'TBA000111222' })];
  const all = matchAll([pay('P-A', { raw: { t: 'TBA000111222' } }), pay('P-B', { raw: { t: 'TBA000111222' } })], o);
  assert.equal([...all.values()].filter(r => r.status === 'matched').length, 1);
});
