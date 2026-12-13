import test from 'node:test';
import assert from 'node:assert/strict';
import { walmartLink } from './bgWalmartLink.ts';

test('a walmart product link in the record wins', () => {
  const raw = JSON.stringify({ upc: '012345678905', deal_item: [{ item_stores: [{ store_slug: 'walmart', link: 'https://www.walmart.com/ip/Some-Item/123456' }] }] });
  assert.deepEqual(walmartLink(raw, 'Some Item'), { url: 'https://www.walmart.com/ip/Some-Item/123456', source: 'product' });
});
test('a UPC beats a model, as a search', () => {
  const l = walmartLink(JSON.stringify({ item: { upc: '012345678905', item_model: 'MX-100' } }), 'Title');
  assert.deepEqual(l, { url: 'https://www.walmart.com/search?q=012345678905', source: 'upc' });
});
test('a model comes before the title; BG item ids are never used', () => {
  assert.equal(walmartLink(JSON.stringify({ item_model: 'MX-100', item: { item_id: 'IT-1' } }), 'Title').source, 'model');
  assert.deepEqual(walmartLink(JSON.stringify({ item: { item_id: 'IT-1' } }), 'Gaming Console 2 pack'), { url: 'https://www.walmart.com/search?q=Gaming%20Console%202%20pack', source: 'title' });
});
test('missing or broken raw falls back to the title; non-walmart links are ignored', () => {
  assert.equal(walmartLink(null, 'T').source, 'title');
  assert.equal(walmartLink('{not json', 'T').source, 'title');
  assert.equal(walmartLink(JSON.stringify({ link: 'https://www.example.com/ip/x' }), 'T').source, 'title');
});

import { withDealStores, storedDealItem } from './bgDealLinks.ts';
const commitment = { commitment_id: 'CM-1', deal_id: 'DL-1' };
const deal = { deal_item: [{ name: 'x', item_stores: [{ store_slug: 'WALMART', link: 'https://www.walmart.com/ip/Fake-Thing/999' }] }] };
test('a commitment merged with its deal stores links to the product page', () => {
  const raw = JSON.stringify(withDealStores(commitment, deal, null));
  assert.deepEqual(walmartLink(raw, 'Fake Thing'), { url: 'https://www.walmart.com/ip/Fake-Thing/999', source: 'product' });
});
test('a deal missing from the list keeps the links already stored', () => {
  const prev = JSON.stringify(withDealStores(commitment, deal, null));
  const next = JSON.stringify(withDealStores(commitment, undefined, prev));
  assert.equal(walmartLink(next, 'Fake Thing').source, 'product');
  assert.equal(storedDealItem(next).length, 1);
});
test('a deal with only another store leaves the title search', () => {
  const other = { deal_item: [{ item_stores: [{ store_slug: 'TARGET', link: 'https://www.target.com/p/x' }] }] };
  assert.equal(walmartLink(JSON.stringify(withDealStores(commitment, other, null)), 'T').source, 'title');
  assert.equal(walmartLink(JSON.stringify(withDealStores(commitment, undefined, null)), 'T').source, 'title');
});
