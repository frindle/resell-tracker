import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buyerChangedTo } from './buyerChangeMatch.ts';

test('buyerChangedTo: only a change to a non-null buyer matches', () => {
  assert.equal(buyerChangedTo(null, 7), true);
  assert.equal(buyerChangedTo(3, 7), true);
  assert.equal(buyerChangedTo(7, 7), false); // unchanged
  assert.equal(buyerChangedTo(7, null), false); // cleared
  assert.equal(buyerChangedTo(null, null), false);
  assert.equal(buyerChangedTo(null, undefined), false); // not in the patch
});
