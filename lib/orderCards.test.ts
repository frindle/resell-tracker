import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitOrderCards, hydrateOrderCards } from './orderCards.ts';
import { calcMiles } from './analytics.ts';

const card = {
  id: 6, name: 'Test Card', last4: '0000', milesProgram: 'Test Points', basePointsPerDollar: 1, rewardsRate: null,
  merchantRates: [{ merchant: 'Amazon', pointsPerDollar: 5 }],
  rateHistory: [
    { effectiveFrom: '0001-01-01', rewardsRate: null, basePointsPerDollar: 1 },
    { effectiveFrom: '2026-06-01', rewardsRate: null, basePointsPerDollar: 3 },
  ],
};
const orders = [
  { id: 1, platform: 'Amazon', cost: 100, shippingCost: 5, orderDate: '2026-07-01', card },
  { id: 2, platform: 'Target', cost: 200, shippingCost: 0, orderDate: '2026-05-01', card },
  { id: 3, platform: 'Target', cost: 50, shippingCost: 0, orderDate: '2026-07-01', card: null },
];

test('miles are the same from the split shape as from the old repeated cards', () => {
  const split = splitOrderCards(orders, [card]);
  assert.deepEqual(split.orders.map(o => o.card), [{ id: 6 }, { id: 6 }, null]);
  assert.equal(Object.keys(split.cards).length, 1);
  const back = hydrateOrderCards(split.orders, split.cards);
  const miles = (list: typeof orders) => list.map(o => (o.card ? calcMiles({ ...o, card: o.card }) : 0));
  assert.deepEqual(miles(back as typeof orders), miles(orders));
  assert.deepEqual(miles(orders), [525, 200, 0]);
});

test('the wire shape carries each card once', () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ id: i, card }));
  const old = JSON.stringify(many).length;
  const split = splitOrderCards(many, [card]);
  assert.ok(JSON.stringify(split).length < old / 10);
});
