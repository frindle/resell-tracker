// Claim payment matcher: made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchClaim, matchAll, claimIdOf, isClaimCandidate, isIdShaped, parseClaim, parseClaimRows, pickClaimRow, fetchClaimRows, type ClaimOrder, type ClaimPayment } from './bgClaims.ts';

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

test('two payments naming different packages of one order both match it exactly', () => {
  const o = [order(1, { trackingNumbers: '1Z999AA10000000001, 1Z999AA10000000002', claimPaid: true })];
  const all = matchAll([pay('P-A', { raw: { t: '1Z999AA10000000001' } }), pay('P-B', { raw: { t: '1Z999AA10000000002' } })], o);
  assert.deepEqual([all.get('P-A')?.orderId, all.get('P-A')?.via, all.get('P-B')?.orderId, all.get('P-B')?.via], [1, 'tracking', 1, 'tracking']);
});

test('amount-only suggestions still skip an order that holds a claim, including one taken earlier in the pass', () => {
  assert.equal(matchClaim(pay('P-1'), [order(1, { claimPaid: true })]).status, 'unmatched');
  const all = matchAll([pay('P-A', { raw: { t: '1Z999AA10000000001' } }), pay('P-B')], [order(1, { trackingNumbers: '1Z999AA10000000001' })]);
  assert.equal(all.get('P-A')?.status, 'matched');
  assert.equal(all.get('P-B')?.status, 'unmatched');
});

test('an unassigned-only payment never auto-links, even when it carries a tracking number or a receipt id', () => {
  const o = [order(1, { trackingNumbers: '1Z999AA10000000001' })];
  const r = matchClaim(pay('P-U', { type: 'ACH', unassigned: true, raw: { memo: '1Z999AA10000000001' } }), o);
  assert.deepEqual([r.status, r.via], ['suggested', 'amount']);
  const rr = matchClaim(pay('P-U', { type: 'ACH', unassigned: true, raw: { memo: 'RCPT-77001' } }), [order(1)], new Map([['RCPT-77001', 1]]));
  assert.deepEqual([rr.status, rr.via], ['suggested', 'amount']);
});

test('the receipt tier needs an 8+ character normalised token', () => {
  const short = matchClaim(pay('P-R', { raw: { reference: 'R-77' } }), [order(5, { expectedCents: 1 })], new Map([['R-77', 5]]));
  assert.equal(short.status, 'unmatched');
  const ok = matchClaim(pay('P-R', { raw: { reference: 'RCPT-7700' } }), [order(5, { expectedCents: 1 })], new Map([['RCPT-7700', 5]]));
  assert.deepEqual([ok.status, ok.via], ['matched', 'receipt']);
});

test('a known claim id embedded in text ("Claim#CL-0000000001") matches', () => {
  const r = matchClaim(pay('P-E', { raw: { note: 'Claim#CL-0000000001' } }), [order(1, { bgClaimId: 'CL-0000000001', expectedCents: 1 }), order(2)]);
  assert.deepEqual([r.status, r.orderId, r.via], ['matched', 1, 'claim-id']);
});

test('claim id is read from a note value; a normal payment note is ignored', () => {
  assert.equal(claimIdOf(pay('P-N1', { raw: { note: 'Claim cl-0000000001' } })), 'CL-0000000001');
  assert.equal(claimIdOf(pay('P-N2', { type: 'ACH', raw: { note: 'Weekly payout for receipts' } })), null);
  assert.equal(claimIdOf(pay('P-N3', { raw: { claim_id: 'CL-0000000009', note: 'Claim CL-0000000001' } })), 'CL-0000000009');
});

const claimRow = (claimId: string, over: Record<string, unknown> = {}, orderOver: Record<string, unknown> = {}) => ({
  claim_id: claimId, payment_id: 'P-00000001', total: '398.00', status: 'PAID', created_dt: '02-01-2027 10:00:00',
  order: { order_id: 'O-1', tracking_id: 'TBA000111222', status: 'LOST', ...orderOver }, ...over,
});
const resp = (rows: unknown[]) => ({ status: 'SUCCESS', payload: { data_count: rows.length, data: rows } });

test('two same-amount payments: each claim row is found by payment_id and picks its own order by tracking', () => {
  const orders = [order(1, { trackingNumbers: 'TBA000111222' }), order(2, { trackingNumbers: '1Z999AA10123456784' })];
  const rows = parseClaimRows(resp([
    claimRow('CL-0000000001', { payment_id: 'P-00000001' }, { tracking_id: 'tba000 111222' }),
    claimRow('CL-0000000002', { payment_id: 'P-00000002' }, { tracking_id: '1Z999AA10123456784' }),
  ]));
  const a = pay('P-00000001', { claim: parseClaim(pickClaimRow('P-00000001', rows, null)) });
  const b = pay('P-00000002', { claim: parseClaim(pickClaimRow('P-00000002', rows, null)) });
  const m = matchAll([a, b], orders);
  assert.deepEqual([m.get('P-00000001')?.orderId, m.get('P-00000001')?.via, m.get('P-00000001')?.claimId], [1, 'tracking', 'CL-0000000001']);
  assert.deepEqual([m.get('P-00000002')?.orderId, m.get('P-00000002')?.via], [2, 'tracking']);
});

test('payment_id is checked first: a row of another payment is not used, even with the same tracking', () => {
  const rows = parseClaimRows(resp([claimRow('CL-0000000009', { payment_id: 'P-00000009' })]));
  assert.equal(pickClaimRow('P-00000001', rows, null), null);
  assert.equal(pickClaimRow('P-00000001', rows, 'CL-0000000009'), null);
});

test('without a payment_id on the row, the filtered claim row still matches by tracking', () => {
  const rows = parseClaimRows(resp([claimRow('CL-0000000001', { payment_id: null })]));
  assert.equal(pickClaimRow('P-00000001', rows, null), null); // unfiltered page: no link to this payment
  const row = pickClaimRow('P-00000001', rows, 'CL-0000000001');
  const r = matchClaim(pay('P-00000001', { raw: { note: 'Claim CL-0000000001' }, claim: parseClaim(row) }), [order(1, { trackingNumbers: 'TBA000111222' }), order(2)]);
  assert.deepEqual([r.status, r.orderId, r.via], ['matched', 1, 'tracking']);
});

test('order id matches the stored group order reference when tracking does not', () => {
  const row = claimRow('CL-0000000001', {}, { tracking_id: '', order_id: 'ord-77' });
  const r = matchClaim(pay('P-00000001', { claim: parseClaim(row) }), [order(1, { groupRef: 'ORD77' }), order(2)]);
  assert.deepEqual([r.status, r.orderId, r.via], ['matched', 1, 'order-ref']);
});

test('without the claim row, same-amount claim payments stay ambiguous', () => {
  const m = matchAll([pay('P-A', { raw: { note: 'Claim CL-0000000001' } }), pay('P-B', { raw: { note: 'Claim CL-0000000002' } })], [order(1), order(2)]);
  assert.equal(m.get('P-A')?.status, 'unmatched');
  assert.deepEqual(m.get('P-A')?.candidates, [1, 2]);
});

test('a reply without status SUCCESS gives no rows, and the payment stays a suggestion', async () => {
  assert.deepEqual(parseClaimRows({ status: 'ERROR', payload: { data: [claimRow('CL-0000000001')] } }), []);
  assert.deepEqual(parseClaimRows({ payload: { data: [claimRow('CL-0000000001')] } }), []);
  assert.deepEqual(parseClaimRows(null), []);
  const got = await fetchClaimRows(['CL-0000000001'], async () => ({ payload: { data: [claimRow('CL-0000000001')] } }));
  assert.deepEqual(got.get('CL-0000000001'), []);
  const r = matchClaim(pay('P-F', { raw: { note: 'Claim CL-0000000001' } }), [order(1)]);
  assert.deepEqual([r.status, r.via], ['suggested', 'amount']);
});

test('a failed list call is skipped without throwing', async () => {
  let errors = 0;
  const got = await fetchClaimRows(['CL-0000000001'], async () => { throw new Error('boom'); }, () => { errors++; });
  assert.equal(got.size, 0);
  assert.equal(errors, 1);
});

test('list calls are cached per run (one unfiltered page for all id-less payments) and capped at 25', async () => {
  let calls = 0;
  const f = async () => { calls++; return resp([claimRow('CL-0000000001')]); };
  await fetchClaimRows(['CL-0000000001', 'CL-0000000001', null, null], f);
  assert.equal(calls, 2);
  calls = 0;
  const ids = Array.from({ length: 40 }, (_, i) => `CL-${String(i).padStart(10, '0')}`);
  const got = await fetchClaimRows(ids, f);
  assert.equal(calls, 25);
  assert.equal(got.size, 25);
});

test('a bgClaimId never matches an amount or other token; a $15.32 claim naming order B tracking links to B', () => {
  const o = [order(1, { bgClaimId: '1532', expectedCents: 1 }), order(2, { trackingNumbers: '1Z999AA10000000002', expectedCents: 1 })];
  const r = matchClaim(pay('P-M', { amountCents: 1532, raw: { amount: '15.32', t: '1Z999AA10000000002' } }), o);
  assert.deepEqual([r.status, r.orderId, r.via], ['matched', 2, 'tracking']);
});

test('claimIdOf accepts only id-shaped values under claim-id keys', () => {
  assert.equal(claimIdOf(pay('P-1', { raw: { claim_status: 'APPROVED' } })), null);
  assert.equal(claimIdOf(pay('P-2', { raw: { claim: { status: 'PAID' } } })), null);
  assert.equal(claimIdOf(pay('P-3', { raw: { claim_id: '15.32' } })), null);
  assert.equal(claimIdOf(pay('P-4', { raw: { claim_id: '02-10-2027' } })), null);
  assert.equal(claimIdOf(pay('P-5', { raw: { claimId: '2027-02-10' } })), null);
  assert.equal(claimIdOf(pay('P-6', { raw: { claim_id: 'CL-0000000123' } })), 'CL-0000000123');
  assert.equal(claimIdOf(pay('P-7', { raw: { claim_number: 4400123 } })), '4400123');
  assert.equal(claimIdOf(pay('P-8', { raw: { claim: { id: 'AB-99001' } } })), 'AB-99001');
  assert.equal(isIdShaped('PAID'), false);
  assert.equal(isIdShaped('12'), false);
});

test('only a positive marker makes a payment a claim', () => {
  const ach = (raw: Record<string, unknown>) => isClaimCandidate(pay('P-C', { type: 'ACH', raw }));
  assert.equal(ach({ is_claim: 0 }), false);
  assert.equal(ach({ is_claim: '0' }), false);
  assert.equal(ach({ is_claim: 'false' }), false);
  assert.equal(ach({ is_claim: false }), false);
  assert.equal(ach({ is_claim: null }), false);
  assert.equal(ach({ claim: null }), false);
  assert.equal(ach({ claim_status: 'APPROVED' }), false);
  assert.equal(ach({ is_claim: 1 }), true);
  assert.equal(ach({ is_claim: true }), true);
  assert.equal(ach({ category: 'Lost claim' }), true);
  assert.equal(ach({ claim: { id: 'CL-0000000042' } }), true);
  assert.equal(ach({ claim_id: 'CL-0000000042' }), true);
  const r = matchClaim(pay('P-C', { type: 'ACH', raw: { is_claim: 0, memo: 'TBA000111222' } }), [order(1, { trackingNumbers: 'TBA000111222' })]);
  assert.equal(r.status, 'unmatched');
});

test('claim wording: negations, "unclaimed" and non-true is_claim values are not claims', () => {
  const ach = (raw: Record<string, unknown>) => isClaimCandidate(pay('P-W', { type: 'ACH', raw }));
  for (const v of ['N/A', 'off', 'f', 'no', 'n', '', '0', 'false', 'null']) assert.equal(ach({ is_claim: v }), false, `is_claim ${v}`);
  for (const v of ['true', 'TRUE', 'Yes', 1, '1', true]) assert.equal(ach({ is_claim: v }), true, `is_claim ${v}`);
  for (const v of ['no claim', 'No claim filed', 'not a claim', 'non-claim', 'un-claim', 'Unclaimed funds', 'never a claim']) {
    assert.equal(ach({ reason: v }), false, v);
    assert.equal(ach({ category: v }), false, v);
  }
  for (const v of ['claim', 'Lost package claim', 'Claim payment', 'Lost, claim paid', 'Refund. Claim']) assert.equal(ach({ reason: v }), true, v);
  assert.equal(isClaimCandidate(pay('P-W', { type: 'Unclaimed funds' })), false);
  assert.equal(isClaimCandidate(pay('P-W', { type: 'no claim' })), false);
  assert.equal(isClaimCandidate(pay('P-W', { type: 'CLAIM' })), true);
});

test('a memo "not a claim" with a tracking number is not matched', () => {
  const o = [order(1, { trackingNumbers: 'TBA000111222' })];
  assert.equal(matchClaim(pay('P-V', { type: 'ACH', raw: { memo: 'not a claim TBA000111222' } }), o).status, 'unmatched');
  assert.equal(matchClaim(pay('P-V', { type: 'ACH', raw: { memo: 'claim TBA000111222' } }), o).status, 'unmatched'); // free text never marks a claim
  assert.equal(matchClaim(pay('P-V', { type: 'ACH', raw: { reason: 'no claim', memo: 'TBA000111222' } }), o).status, 'unmatched');
});

test('isIdShaped rejects phone numbers, ZIP+4, years, times and dates', () => {
  for (const v of ['555-123-4567', '(555) 123-4567', '+1 555 123 4567', '+1-555-123-4567', '12345-6789', '2027', '1999', '10:45', '10:45:30', '10:45 PM', '10:45:30Z', '2027-02-10', '02/10/2027', 'Feb 10, 2027', '10 Feb 2027', '2027-02-10T10:00:00Z'])
    assert.equal(isIdShaped(v), false, v);
  for (const v of ['CL-0000000001', '0000000001', '1Z999AA10123456784', 'CLM48213', '48213', '123456789012']) assert.equal(isIdShaped(v), true, v);
});

test('a PURCHASE reason is not a claim candidate through unassigned alone', async () => {
  const { isClaimCandidate } = await import('./bgClaims.ts');
  const p = { paymentId: 'P1', type: null, amountCents: 100, paidDate: '2027-01-01', unassigned: true };
  assert.equal(isClaimCandidate({ ...p, raw: { reason: 'PURCHASE' } }), false);
  assert.equal(isClaimCandidate({ ...p, raw: {} }), true);
  assert.equal(isClaimCandidate({ ...p, raw: { reason: 'CLAIM' } }), true);
});
