import test from 'node:test';
import assert from 'node:assert/strict';
import { asinFromUrl, indexAsinPrices, isAsin } from './asinPrices.ts';

test('isAsin: 10 upper-case letters or digits only', () => {
  assert.equal(isAsin('B000TEST01'), true);
  assert.equal(isAsin('b000test01'), false);
  assert.equal(isAsin('B000TEST0'), false);
  assert.equal(isAsin('B000TEST01X'), false);
  assert.equal(isAsin(undefined), false);
});

test('asinFromUrl reads dp and gp/product links, not other hosts', () => {
  assert.equal(asinFromUrl('https://www.amazon.com/Some-Name/dp/b000test01/ref=x?th=1'), 'B000TEST01');
  assert.equal(asinFromUrl('https://amazon.com/gp/product/B000TEST02'), 'B000TEST02');
  assert.equal(asinFromUrl('https://www.example.com/dp/B000TEST03'), null);
  assert.equal(asinFromUrl('https://www.amazon.com/s?k=thing'), null);
  assert.equal(asinFromUrl(null), null);
});

test('indexAsinPrices matches BFMR and BG deals by ASIN', () => {
  const bfmr = [
    { title: 'Widget', payout_price: 50, retail_price: 40, items: [{ retailer_links: [{ retailer: 'Amazon', identifier_id: 'B000TEST01' }, { retailer: 'Target', identifier_id: 'B000TEST09' }] }] },
    { title: 'No payout', payout_price: 0, items: [{ retailer_links: [{ retailer: 'Amazon', identifier_id: 'B000TEST01' }] }] },
  ];
  const bg = [
    { title: 'Widget BG', price: '48.50', commission: '1.00', deal_item: [{ item_stores: [{ link: 'https://www.amazon.com/dp/B000TEST01' }, { link: 'https://www.target.com/p/x' }] }] },
    { title: 'Other', price: '5', commission: '0.00', deal_item: [{ item_stores: [{ link: 'https://www.amazon.com/dp/B000TEST02' }] }] },
  ];
  const idx = indexAsinPrices(bfmr, bg);
  assert.deepEqual(idx.get('B000TEST01'), [
    { group: 'BFMR', title: 'Widget', payout: 50, retail: 40 },
    { group: 'BG', title: 'Widget BG', payout: 49.5, retail: 48.5 },
  ]);
  assert.deepEqual(idx.get('B000TEST02'), [{ group: 'BG', title: 'Other', payout: 5, retail: 5 }]);
  assert.equal(idx.has('B000TEST09'), false);
});
