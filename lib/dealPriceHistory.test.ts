import test from 'node:test';
import assert from 'node:assert/strict';
import { bfmrDealPrice, bgDealPrice, bigskyDealPrice, changedPrices, type LastPrice } from './dealPriceHistory.ts';

const last = (o: Partial<LastPrice>): Map<string, LastPrice> => new Map([['DL-1', { dealId: 'DL-1', retailPrice: 179, payoutPrice: 180, commission: 1, reliable: true, ...o }]]);
const deal = (price: string, commission: string) => bgDealPrice({ key: 'k', deal_id: 'DL-1', title: 'Widget', price, commission })!;

test('BuyingGroup pays the price plus the commission', () => {
  assert.deepEqual(deal('179.00', '1.00'), { group: 'bg', dealId: 'DL-1', title: 'Widget', retailPrice: 179, payoutPrice: 180, commission: 1 });
});

test('a deal with no commission is recorded, and pays its price', () => {
  assert.equal(deal('179.00', '0').payoutPrice, 179);
  assert.equal(changedPrices([deal('179.00', '0')], new Map()).length, 1);
  assert.equal(bgDealPrice({ deal_id: 'DL-1', price: '0' }), null);
});

test('a price change with the same commission is a change; nothing changed is not', () => {
  assert.equal(changedPrices([deal('169.00', '1.00')], last({})).length, 1);
  assert.equal(changedPrices([deal('179.00', '1.00')], last({})).length, 0);
  // Same payout, different split: still recorded.
  assert.equal(changedPrices([deal('180.00', '0')], last({})).length, 1);
});

test('an old unreliable row never counts as the last price', () => {
  assert.equal(changedPrices([deal('179.00', '1.00')], last({ reliable: false })).length, 1);
});

test('BFMR and BigSky', () => {
  assert.deepEqual(bfmrDealPrice({ slug: 'w', title: 'Widget', retail_price: 100, payout_price: 103.5 }), { group: 'bfmr', dealId: 'w', title: 'Widget', retailPrice: 100, payoutPrice: 103.5, commission: null });
  assert.equal(bigskyDealPrice({ dealId: 'd', itemName: 'Widget', dealPrice: 95 })!.payoutPrice, 95);
  assert.equal(bfmrDealPrice({ slug: 'w', payout_price: 'x' }), null);
});
