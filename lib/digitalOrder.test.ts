import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSkippedDigitalOrder } from './digitalOrder.ts';

test('a Kindle book on a D01 order is skipped; a digital gift card and a physical order are not', () => {
  assert.equal(isSkippedDigitalOrder('D01-1234567-1234567', 'Some Novel (Series Book 5)'), true);
  assert.equal(isSkippedDigitalOrder('d01-1234567-1234567', ''), true);
  assert.equal(isSkippedDigitalOrder('D01-1234567-1234567', 'Amazon.com eGift Card'), false);
  assert.equal(isSkippedDigitalOrder('D01-1234567-1234567', 'Apple Gift Card - App Store'), false);
  assert.equal(isSkippedDigitalOrder('111-1234567-1234567', 'Some Novel (Series Book 5)'), false);
  assert.equal(isSkippedDigitalOrder(null, null), false);
});
