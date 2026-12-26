import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeDisputes, parseBgDisputes, replyShape } from './bgDisputes.ts';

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
  const first = mergeDisputes({}, seen('requested'), new Map([['R-1', 5]]));
  assert.deepEqual(first, { next: { 'DS-1': { orderId: 5, status: 'requested', told: 'requested' } }, changed: [] });
  const accepted = mergeDisputes(first.next, seen('accepted'), new Map()); // the receipt no longer maps: the order stays
  assert.deepEqual(accepted, { next: { 'DS-1': { orderId: 5, status: 'accepted', told: 'requested' } }, changed: ['DS-1'] });
  assert.deepEqual(mergeDisputes(accepted.next, [], new Map()).changed, ['DS-1']);
});

test('the logged shape has field names and masked ids, never an item, an order or a number', () => {
  assert.equal(replyShape({ payload: { rows: { item: 'Console', order_number: '555', dispute_id: 'DS-123', 'DS-9': 1, status: 'Requested' } } }), 'item,order_number,dispute_id=DS-999,status=Requested');
});
