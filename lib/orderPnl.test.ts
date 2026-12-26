import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderPnl } from './orderPnl.ts';

const base = { salePrice: 120, cost: 100, shippingCost: 5, insuranceCost: 2, returnedCost: 0, cashbackAmount: 3, portalCashback: 1, amexOfferDollars: 0 };
const card = (value: number, sent: boolean) => ({ value, ccSubmittedAt: sent ? '2026-11-13' : null });

test('plain order: sale - cost + credits', () => {
  const p = orderPnl(base);
  assert.equal(p.share, 1);
  assert.equal(p.cost, 107);
  assert.equal(p.credits, 4);
  assert.equal(p.effCost, 103);
  assert.equal(p.profit, 17);
});
test('returned units come off the cost, and their share of the cashback goes back', () => {
  // 50 of 107 returned: cashback 3 -> 1.60, portal 1 -> 0.53
  assert.equal(orderPnl({ ...base, returnedCost: 50, salePrice: 60 }).profit, 60 - 57 + 1.6 + 0.53);
});
test('null sale counts as 0, null optional fields as 0', () => {
  assert.equal(orderPnl({ salePrice: null, cost: 10, shippingCost: 0, cashbackAmount: 0 }).profit, -10);
});
test('order 1039 shape: 4 of 8 $50 cards sent for $160 is not a -$160 loss', () => {
  const giftCards = [...Array(8)].map((_, i) => card(50, i < 4));
  const p = orderPnl({ salePrice: 160, cost: 319.96, shippingCost: 0, cashbackAmount: 0, giftCards });
  assert.equal(p.share, 0.5);
  assert.equal(p.cost, 159.98);
  assert.ok(Math.abs(p.profit - 0.02) < 1e-9);
});
test('no cards sent: nothing sold, nothing counted', () => {
  const p = orderPnl({ salePrice: null, cost: 100, shippingCost: 0, cashbackAmount: 2, giftCards: [card(50, false), card(50, false)] });
  assert.equal(p.profit, 0);
});
test('the Costco member reward is counted like points: not a credit, not in profit', () => {
  const p = orderPnl({ ...base, memberReward: 2 });
  assert.equal(p.credits, 4);
  assert.equal(p.profit, orderPnl(base).profit);
  assert.equal(p.reward, 2);
});
test('the Costco reward is scaled to the sent share and still out of profit', () => {
  const giftCards = [card(50, true), card(50, false)];
  const p = orderPnl({ ...base, memberReward: 2, giftCards });
  assert.equal(p.reward, 1);
  assert.equal(p.profit, orderPnl({ ...base, giftCards }).profit);
});
test('a short-paid order counts what was paid, not the expected payout', () => {
  assert.equal(orderPnl({ ...base, salePrice: 300, bgShortPaid: 5 }).sale, 295);
  assert.equal(orderPnl({ ...base, salePrice: 300, bgShortPaid: null }).sale, 300);
  assert.equal(orderPnl({ ...base, salePrice: null, bgShortPaid: 5 }).sale, 0);
});

test('a fully refunded order makes nothing: card and portal cashback go back too', () => {
  const p = orderPnl({ salePrice: 0, cost: 500, shippingCost: 0, returnedCost: 500, cashbackAmount: 25, portalCashback: 10 });
  assert.equal(p.credits, 0);
  assert.equal(p.profit, 0);
});
test('cashback the form already saved net of the return is not reduced twice', () => {
  const o = { salePrice: 100, cost: 200, shippingCost: 0, returnedCost: 100, card: { id: 1, rewardsRate: 5 } };
  assert.equal(orderPnl({ ...o, cashbackAmount: 5 }).credits, 5); // 5% of the kept 100
  assert.equal(orderPnl({ ...o, cashbackAmount: 10 }).credits, 5); // 5% of the full 200, as an import saves it
  assert.equal(orderPnl({ ...o, cashbackAmount: 8 }).credits, 4); // typed: scaled
  // The rate is the one on the order date.
  const card = { id: 1, rewardsRate: 5, rateHistory: [{ effectiveFrom: '2026-06-01', rewardsRate: 5, basePointsPerDollar: null }, { effectiveFrom: '2026-01-01', rewardsRate: 2, basePointsPerDollar: null }] };
  assert.equal(orderPnl({ ...o, card, orderDate: '2026-03-01', cashbackAmount: 2 }).credits, 2);
});
test('a paid claim is the sale of a lost order, and settles a sold one without counting twice', () => {
  assert.equal(orderPnl({ salePrice: 0, cost: 500, shippingCost: 0, cashbackAmount: 0, bgClaimPaidAmount: 520 }).profit, 20);
  assert.equal(orderPnl({ salePrice: null, cost: 500, shippingCost: 0, cashbackAmount: 0, bgClaimPaidAmount: 520 }).profit, 20);
  const sold = { ...base, salePrice: 120, bgShortPaid: 60, bgPaidAmount: 60 };
  assert.equal(orderPnl(sold).sale, 60);
  assert.equal(orderPnl({ ...sold, bgClaimPaidAmount: 60 }).sale, 120);
  assert.equal(orderPnl({ ...base, salePrice: 120, bgClaimPaidAmount: 120 }).sale, 120);
  // Marked paid by hand with no amount: the sale price was received, the claim is not added to it.
  assert.equal(orderPnl({ ...base, salePrice: 120, salePriceSynced: true, bgClaimPaidAmount: 40 }).sale, 120);
});
