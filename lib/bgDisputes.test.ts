import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptedOrderIds, disputeFacts, disputeLine, fieldNames, mergeDisputes, openAfterDispute, parseBgDisputes, replyShape } from './bgDisputes.ts';

test('ids are found by shape, the row\'s own status wins over a nested one, and an unreadable row is counted, not guessed', () => {
  const raw = { count: 3, results: [
    { receipt: { receipt_id: 'R-111', status: 'PAID' }, dispute_id: 'DS-1', receipt_status: 'PAID', status: 'ON_HOLD' },
    { id: 7, code: 'DS-2', order: 'R-222', status: 3, status_name: 'Requested', note: null },
    { dispute_id: 'DS-3', status: 'Accepted' },
  ] };
  assert.deepEqual(parseBgDisputes(raw), { rows: 3, disputes: [{ id: 'DS-1', receiptId: 'R-111', status: 'on hold' }, { id: 'DS-2', receiptId: 'R-222', status: 'requested' }] });
  assert.equal(parseBgDisputes({ status: 'success', payload: { pages: 1, disputes: raw.results } }).disputes.length, 2);
  assert.deepEqual(parseBgDisputes({ payload: { disputes: [] } }), { disputes: [], rows: 0 });
  assert.throws(() => parseBgDisputes({ detail: 'nope' }), /unexpected dispute list: detail$/);
});

test('a first sight is not a change; a new status is one until it is told; a dispute that leaves the page is kept', () => {
  const seen = (status: string) => [{ id: 'DS-1', receiptId: 'R-1', status }];
  const first = mergeDisputes({}, seen('requested'), new Map([['R-1', 5]]), '2027-03-01');
  assert.deepEqual(first, { next: { 'DS-1': { orderId: 5, status: 'requested', told: 'requested', firstSeen: '2027-03-01', statusAt: '2027-03-01' } }, changed: [] });
  const accepted = mergeDisputes(first.next, seen('accepted'), new Map(), '2027-03-05'); // the receipt no longer maps: the order stays
  assert.deepEqual(accepted, { next: { 'DS-1': { orderId: 5, status: 'accepted', told: 'requested', firstSeen: '2027-03-01', statusAt: '2027-03-05' } }, changed: ['DS-1'] });
  assert.deepEqual(mergeDisputes(accepted.next, [], new Map()).changed, ['DS-1']);
});

test('the logged shape has field names and masked ids, never an item, an order or a number', () => {
  assert.equal(replyShape({ payload: { rows: { item: 'Console', order_number: '555', dispute_id: 'DS-123', 'DS-9': 1, status: 'Requested' } } }), 'item,order_number,dispute_id=DS-999,status=Requested');
});

test('facts keep date-like and money-like scalars and a short clean note; ids, names, contact details and tracking-like text are dropped', () => {
  const row = { dispute_id: 'DS-1', created_at: '2027-01-05 10:00:00', requested_amount: '4.00', approved_total: 2, buyer_name: 'Pat', ship_address: '1 Main St', reason: 'price mismatch', paid: 'yes', refund_id: 55 };
  assert.deepEqual(disputeFacts(row), { dates: { created_at: '2027-01-05' }, amounts: { requested_amount: 400, approved_total: 200 }, note: 'price mismatch' });
  assert.equal(disputeFacts({ note: 'call 5551234567' }).note, undefined);
  assert.equal(disputeFacts({ note: 'mail a@b.co' }).note, undefined);
  assert.equal(disputeFacts({ note: 'pkg 1Z999AA10123456784' }).note, undefined);
  assert.equal(fieldNames([row]), 'approved_total,buyer_name,created_at,dispute_id,paid,reason,refund_id,requested_amount,ship_address');
});

test('the line says only what is known', () => {
  assert.equal(disputeLine({ orderId: 1, status: 'requested', told: 'requested', firstSeen: '2027-03-01', statusAt: '2027-03-01' }), 'Dispute: requested, first seen 2027-03-01.');
  assert.equal(disputeLine({ orderId: 1, status: 'requested', told: 'requested', dates: { created_at: '2027-01-05' }, amounts: { requested_amount: 400 } }), 'Dispute: requested, opened 2027-01-05, asked $4.00.');
  assert.equal(disputeLine({ orderId: 1, status: 'accepted', told: 'accepted', firstSeen: '2027-03-01', statusAt: '2027-03-05', amounts: { approved_total: 200 } }), 'Dispute: accepted, first seen 2027-03-01, changed 2027-03-05, corrected to $2.00.');
});

test('only accepted disputes with a known order count as accepted orders', () => {
  const d = (orderId: number | null, status: string) => ({ orderId, status, told: status });
  assert.deepEqual([...acceptedOrderIds({ 'DS-1': d(5, 'accepted'), 'DS-2': d(null, 'accepted'), 'DS-3': d(6, 'denied') })], [5]);
});

test('an order whose dispute was accepted is open again only while less than the corrected price is paid', () => {
  const accepted = new Set([5]);
  const open = (id: number, bgExpectedPayout: number | null, bgPaidAmount: number | null) => openAfterDispute({ id, bgExpectedPayout, bgPaidAmount }, accepted);
  assert.equal(open(5, 120, 100), true);
  assert.equal(open(5, 120, null), true);
  assert.equal(open(5, 120, 120), false);
  assert.equal(open(5, 120, 119.995), false); // a cent of rounding is not a debt
  assert.equal(open(5, null, 100), false);
  assert.equal(open(6, 120, 100), false);     // no accepted dispute: a paid mark set by hand stands
});
