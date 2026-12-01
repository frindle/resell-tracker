import test from 'node:test';
import assert from 'node:assert/strict';
import { ownsRow, mayTouchBuyer, mayMoveReceipt } from './rowOwner.ts';

test('mayMoveReceipt: unlinked or on the caller own order only', () => {
  assert.equal(mayMoveReceipt(1, null), true);
  assert.equal(mayMoveReceipt(1, { userId: 1 }), true);
  assert.equal(mayMoveReceipt(1, { userId: 2 }), false);
  assert.equal(mayMoveReceipt(1, { userId: null }), false);
  assert.equal(mayMoveReceipt(null, null), false);
});

test('ownsRow: only the owner, never an anonymous caller', () => {
  assert.equal(ownsRow(1, 1), true);
  assert.equal(ownsRow(1, 2), false);
  assert.equal(ownsRow(1, null), false);
  assert.equal(ownsRow(null, null), false);
});

test('mayTouchBuyer: blocked when another user uses the buyer', () => {
  assert.equal(mayTouchBuyer(1, [1, 1]), true);
  assert.equal(mayTouchBuyer(1, [1, 2]), false);
  assert.equal(mayTouchBuyer(1, []), true);
  assert.equal(mayTouchBuyer(1, [null, 1]), true);
  assert.equal(mayTouchBuyer(null, []), false);
});
