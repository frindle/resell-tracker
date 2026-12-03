import test from 'node:test';
import assert from 'node:assert/strict';
import { storeCardMilesRate, stackedBonus } from './storeCard.ts';
import { calcMiles } from './analytics.ts';

const rates = (...r: number[]) => r.map(pointsPerDollar => ({ merchant: 'Amazon', pointsPerDollar }));

test('the bonus stacks on card 1 only; a retired sibling already includes it', () => {
  assert.equal(stackedBonus(1, 3), 3);
  assert.equal(stackedBonus(20, 3), 0);
  assert.equal(stackedBonus(7, 3), 0);
  assert.equal(storeCardMilesRate({ id: 20, merchantRates: rates(8) }, 'Amazon', 3), null);
  assert.equal(storeCardMilesRate({ id: 7, merchantRates: rates(2) }, 'Amazon', 3), null);
  assert.equal(storeCardMilesRate({ id: 1, merchantRates: rates(5) }, 'Amazon', 3), 8);
  assert.equal(storeCardMilesRate({ id: 1, merchantRates: rates(5, 6, 7, 8) }, 'Amazon', 3), 8);
});

test('miles on the dashboard agree with the orders page for card 1 and a bonus, and do not move for other cards', () => {
  const o = { cost: 100, shippingCost: 0, platform: 'Amazon', orderDate: '2026-11-05', noRushBonusPercent: 3 };
  assert.equal(calcMiles({ ...o, card: { id: 1, milesProgram: null, basePointsPerDollar: null, merchantRates: rates(5) } }), 800);
  assert.equal(calcMiles({ ...o, card: { id: 20, milesProgram: null, basePointsPerDollar: null, merchantRates: rates(8) } }), 800);
});
