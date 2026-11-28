import test from 'node:test';
import assert from 'node:assert/strict';

import { assignFollowUp, rejectedDuringRead, rematchOutcome, waitingInQueue } from './photoOcrPlan.ts';

test('only an order rejected during the read drops the reading', () => {
  assert.equal(rejectedDuringRead(null, null), false);
  assert.equal(rejectedDuringRead(undefined, null), false);
  assert.equal(rejectedDuringRead('[4]', '[4]'), false);
  assert.equal(rejectedDuringRead(null, '[4]'), true);
  assert.equal(rejectedDuringRead('[4]', '[4,5]'), true);
});

test('a photo being read is not waiting in the queue', () => {
  assert.equal(waitingInQueue(true, false), true);
  assert.equal(waitingInQueue(true, true), false);
  assert.equal(waitingInQueue(false, false), false);
});

test('assigning: read photos link, waiting ones are left, the rest are queued', () => {
  assert.equal(assignFollowUp('done', false, true), 'link');
  assert.equal(assignFollowUp('pending', true, true), 'none');
  // Being read now, or uploaded with OCR off and never queued.
  assert.equal(assignFollowUp('pending', false, true), 'enqueue');
  assert.equal(assignFollowUp('error', false, true), 'enqueue');
  assert.equal(assignFollowUp(undefined, false, true), 'enqueue');
  assert.equal(assignFollowUp('pending', false, false), 'none');
});

const prev = { strength: 'ambiguous', suggestedOrderId: null, giftCardId: null, reason: 'old', alternatives: '[7,8]' };
const none = { strength: 'none', orderId: null, giftCardId: null, reason: 'No order fits', alternatives: [] as number[] };

test('rematch: a none result clears an ambiguous row but leaves a none row alone', () => {
  assert.deepEqual(rematchOutcome(prev, none), { write: true, found: false });
  assert.deepEqual(rematchOutcome({ ...prev, strength: 'none', alternatives: '[]' }, none), { write: false, found: false });
});

test('rematch: a still ambiguous result is not counted as pointing at an order', () => {
  const m = { strength: 'ambiguous', orderId: null, giftCardId: null, reason: 'new', alternatives: [7, 9] };
  assert.deepEqual(rematchOutcome(prev, m), { write: true, found: false });
  assert.deepEqual(rematchOutcome(prev, { ...m, reason: 'old', alternatives: [7, 8] }), { write: false, found: false });
});

test('rematch: exact and likely results are written and counted', () => {
  assert.deepEqual(rematchOutcome(prev, { ...none, strength: 'likely', orderId: 3 }), { write: true, found: true });
  assert.deepEqual(rematchOutcome({ ...prev, strength: 'none' }, { ...none, strength: 'exact', orderId: 3 }), { write: true, found: true });
});
