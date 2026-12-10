// Claim payment matcher: made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchClaim, matchAll, claimIdOf, parseClaim, fetchClaims, type ClaimOrder, type ClaimPayment } from './bgClaims.ts';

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

test('claim id is read from a note value; a normal payment note is ignored', () => {
  assert.equal(claimIdOf(pay('P-N1', { raw: { note: 'Claim cl-0000000001' } })), 'CL-0000000001');
  assert.equal(claimIdOf(pay('P-N2', { type: 'ACH', raw: { note: 'Weekly payout for receipts' } })), null);
  assert.equal(claimIdOf(pay('P-N3', { raw: { claim_id: 'CL-0000000009', note: 'Claim CL-0000000001' } })), 'CL-0000000009');
});

const claimResp = (id: string, tracking: string) => ({ status: 'SUCCESS', payload: { data: { claim_id: id, order: { tracking_id: tracking, status: 'LOST' } } } });

test('two same-amount claim payments resolve to their own orders by the claims tracking numbers', () => {
  const orders = [order(1, { trackingNumbers: 'TBA000111222' }), order(2, { trackingNumbers: '1Z999AA10123456784' })];
  const a = pay('P-A', { raw: { note: 'Claim CL-0000000001' }, claim: parseClaim(claimResp('CL-0000000001', 'tba000 111222')) });
  const b = pay('P-B', { raw: { note: 'Claim CL-0000000002' }, claim: parseClaim(claimResp('CL-0000000002', '1Z999AA10123456784')) });
  const m = matchAll([a, b], orders);
  assert.deepEqual([m.get('P-A')?.orderId, m.get('P-A')?.via], [1, 'tracking']);
  assert.deepEqual([m.get('P-B')?.orderId, m.get('P-B')?.via], [2, 'tracking']);
});

test('without the claim, same-amount claim payments stay ambiguous', () => {
  const m = matchAll([pay('P-A', { raw: { note: 'Claim CL-0000000001' } }), pay('P-B', { raw: { note: 'Claim CL-0000000002' } })], [order(1), order(2)]);
  assert.equal(m.get('P-A')?.status, 'unmatched');
  assert.deepEqual(m.get('P-A')?.candidates, [1, 2]);
});

test('a failed claim fetch is skipped without throwing; the payment stays a suggestion', async () => {
  let errors = 0;
  const got = await fetchClaims(['CL-0000000001'], async () => { throw new Error('boom'); }, () => { errors++; });
  assert.equal(got.size, 0);
  assert.equal(errors, 1);
  const r = matchClaim(pay('P-F', { raw: { note: 'Claim CL-0000000001' } }), [order(1)]);
  assert.deepEqual([r.status, r.via], ['suggested', 'amount']);
});

test('claim fetches are cached per run and capped at 25', async () => {
  let calls = 0;
  const f = async (id: string) => { calls++; return claimResp(id, 'TBA000111222'); };
  await fetchClaims(['CL-0000000001', 'CL-0000000001', 'CL-0000000001'], f);
  assert.equal(calls, 1);
  calls = 0;
  const ids = Array.from({ length: 40 }, (_, i) => `CL-${String(i).padStart(10, '0')}`);
  const got = await fetchClaims(ids, f);
  assert.equal(calls, 25);
  assert.equal(got.size, 25);
});
