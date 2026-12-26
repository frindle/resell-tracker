import test from 'node:test';
import assert from 'node:assert/strict';
import { cardWorksAt, cleanPrefs, guessCardStores, householdOf, parsePrefs, withStoreDefaults, DEFAULT_PREFS } from './prefs.ts';
import { storeKey } from './stores.ts';

test('store names in any spelling are one store', () => {
  assert.deepEqual(['Best Buy', 'BestBuy.com', "Sam's Club", 'walmart.com', 'New Shop'].map(storeKey), ['bestbuy', 'bestbuy', 'samsclub', 'walmart', 'newshop']);
});

test('before the first save the stores ordered from are on, but never Best Buy; after it nothing is guessed', () => {
  const p = withStoreDefaults(DEFAULT_PREFS, ['Amazon', 'Best Buy']);
  assert.deepEqual(p.stores, { amazon: true, bestbuy: false });
  assert.deepEqual(withStoreDefaults({ ...DEFAULT_PREFS, saved: true }, ['Amazon']).stores, {});
});

test('bad input is dropped, and ids the caller did not allow are not stored', () => {
  const p = cleanPrefs({
    stores: { 'Best Buy': true, walmart: 'yes' }, costco: 'gold', minProfit: -5, maxUnits: 9999, groupCaps: { bfmr: '2000', nope: 5 },
    cards: { 1: { creditLimit: '5000', dueDay: 40, caps: [{ store: 'Costco', period: 'quarter', amount: 1500, rateAfter: 1 }, { period: 'week', amount: 1 }] }, 2: { creditLimit: 1 } }, household: [7, 8, 'x'],
  }, { cardIds: new Set([1]), userIds: new Set([7]) });
  assert.deepEqual(p.stores, { bestbuy: true });
  assert.deepEqual([p.costco, p.minProfit, p.maxUnits, p.groupCaps, p.household], ['none', 1, 2, { bfmr: 2000 }, [7]]);
  assert.deepEqual(p.cards, { 1: { creditLimit: 5000, caps: [{ store: 'costco', period: 'quarter', amount: 1500, rateAfter: 1 }] } });
  assert.deepEqual(parsePrefs('not json'), DEFAULT_PREFS);
});

test('a household counts only when both people say so', () => {
  const m = new Map([[1, { household: [2, 3, 1] }], [2, { household: [1] }], [3, { household: [] }]]);
  assert.deepEqual(householdOf(1, m), [2]);
  assert.deepEqual(householdOf(3, m), []);
  assert.deepEqual(householdOf(9, m), []);
});

test("a store's own card is kept to that store, and Costco never gets an Amex", () => {
  assert.deepEqual(['Amazon Store Card', 'Prime Visa', 'Blue Cash'].map(guessCardStores), [['amazon'], ['amazon'], []]);
  assert.equal(cardWorksAt({ name: 'Amazon Store Card' }, undefined, 'walmart'), false);
  assert.equal(cardWorksAt({ name: 'Amazon Visa' }, { stores: [] }, 'walmart'), true); // the person said any store
  assert.equal(cardWorksAt({ name: 'Blue Cash', milesProgram: 'Amex MR' }, undefined, 'costco'), false);
  assert.equal(cardWorksAt({ name: 'Plain Visa' }, { stores: ['costco'] }, 'amazon'), false);
});
