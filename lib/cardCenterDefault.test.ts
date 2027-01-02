import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultCardCenterBuyerId, isGiftCardDescription } from './cardCenterDefault.ts';

const buyers = [{ id: 1, name: 'BFMR' }, { id: 2, name: 'CardCenter' }];

test('imported gift cards default to CardCenter, only when the order has no buyer', () => {
  assert.equal(defaultCardCenterBuyerId(null, buyers), 2);
  assert.equal(defaultCardCenterBuyerId(null, [{ id: 3, name: 'Card Center' }]), 3);
  assert.equal(defaultCardCenterBuyerId(1, buyers), null);
  assert.equal(defaultCardCenterBuyerId(null, [buyers[0]]), null);
});

test('a gift card order is recognised by its description', () => {
  for (const d of ['DoorDash Two $50 eGift Cards', 'Example e-Gift', 'Example Gift Card, $100']) assert.equal(isGiftCardDescription(d), true, d);
  for (const d of ['Example 65" TV', 'Giftware set', '', null]) assert.equal(isGiftCardDescription(d), false, String(d));
});
