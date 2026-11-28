import test from 'node:test';
import assert from 'node:assert/strict';
import { accountLabel, labeller } from './accountLabel.ts';

test('a linked card names the account, with the account last four', () => {
  assert.equal(accountLabel({ name: 'Account (1111)', last4: '1111' }, { id: 1, name: 'Test Rewards', last4: '2222' }), 'Test Rewards (1111)');
});
test('the card last four is used when the account has none', () => {
  assert.equal(accountLabel({ name: 'Card', last4: null }, { id: 1, name: 'Test Card', last4: '3333' }), 'Test Card (3333)');
  assert.equal(accountLabel({ name: 'Card', last4: null }, { id: 1, name: 'Test Card', last4: null }), 'Test Card');
});
test('no card, or a blank card name, keeps the bank name', () => {
  assert.equal(accountLabel({ name: 'Checking (4444)', last4: '4444' }, null), 'Checking (4444)');
  assert.equal(accountLabel({ name: 'Checking (4444)', last4: '4444' }, { id: 1, name: '  ', last4: null }), 'Checking (4444)');
});
test('labeller looks the card up by id', () => {
  const l = labeller([{ id: 7, name: 'Test Card', last4: '5555' }]);
  assert.equal(l({ name: 'Bank Name (5555)', last4: '5555', creditCardId: 7 }), 'Test Card (5555)');
  assert.equal(l({ name: 'Bank Name (6666)', last4: '6666', creditCardId: 8 }), 'Bank Name (6666)');
  assert.equal(l({ name: 'Savings (7777)', last4: '7777', creditCardId: null }), 'Savings (7777)');
});
