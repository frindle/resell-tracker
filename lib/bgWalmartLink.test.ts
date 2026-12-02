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
