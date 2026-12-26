import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelledBy } from './cancelBy.ts';
import { cancelDetails } from './emailParse.ts';

test('a store that says it cancelled', () => {
  assert.equal(cancelledBy('We had to cancel your order.'), 'store');
  assert.equal(cancelledBy('Your order was canceled because it exceeds the quantity limit for this item.'), 'store');
  assert.equal(cancelledBy('We’ve canceled 2 items from your order.'), 'store');
});

test('a cancel the person asked for', () => {
  assert.equal(cancelledBy('Your order has been cancelled as you requested.'), 'self');
  assert.equal(cancelledBy('Your cancellation request was completed.'), 'self');
  assert.equal(cancelledBy('You canceled this order.'), 'self');
});

test('anything else, or both at once, is not known', () => {
  assert.equal(cancelledBy('Your order has been cancelled.'), null);
  assert.equal(cancelledBy('We cancelled your order as you requested.'), null);
  // The courtesy line is not a statement about who cancelled.
  assert.equal(cancelledBy("Your order was cancelled. If you did not request this cancellation, contact us."), null);
});

test('the parsed cancel email carries it only when known', () => {
  assert.equal(cancelDetails('Your order has been cancelled', 'We had to cancel your order. Refund $10.00').by, 'store');
  assert.equal('by' in cancelDetails('Your order has been cancelled', 'Your order has been cancelled. Refund $10.00'), false);
});
