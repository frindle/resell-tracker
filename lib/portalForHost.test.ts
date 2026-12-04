import test from 'node:test';
import assert from 'node:assert/strict';
import { bestForHost, cleanHost } from './portalForHost.ts';

const rows = [
  { id: 1, merchant: 'Best Buy', category: '', portal: 'TopCashback', rate: '2%', clickUrl: 'https://portal.example/topcashback/bestbuy', updatedAt: '2026-12-01T00:00:00.000Z' },
  { id: 2, merchant: 'Best Buy', category: '', portal: 'Rebates', rate: '4%', clickUrl: null, updatedAt: '2026-12-03T00:00:00.000Z' },
  { id: 3, merchant: 'Best Buy', category: '', portal: 'Rakuten', rate: '8%', clickUrl: null, updatedAt: '2026-12-02T00:00:00.000Z' },
  { id: 4, merchant: 'Target', category: '', portal: 'Rebates', rate: 'Excluded', clickUrl: null, updatedAt: '2026-12-02T00:00:00.000Z' },
];

test('best is the highest cash rate, with a go link and the newest update', () => {
  const r = bestForHost('www.bestbuy.com', rows);
  assert.equal(r?.merchant, 'Best Buy');
  assert.deepEqual(r?.best, { portal: 'Rebates', rate: '4%', clickUrl: null });
  assert.equal(r?.goUrl, '/go?url=https%3A%2F%2Fwww.bestbuy.com%2F&src=ext&merchant=Best+Buy');
  assert.equal(r?.asOf, '2026-12-03T00:00:00.000Z');
});

test('an ignored portal is skipped, and its link is used when it wins', () => {
  assert.equal(bestForHost('bestbuy.com', rows, ['rebates'])?.best.portal, 'TopCashback');
  assert.equal(bestForHost('bestbuy.com', rows, ['rebates'])?.best.clickUrl, 'https://portal.example/topcashback/bestbuy');
});

test('no merchant, or only excluded rates, is null', () => {
  assert.equal(bestForHost('example.org', rows), null);
  assert.equal(bestForHost('target.com', rows), null);
  assert.equal(bestForHost('bestbuy-deals.example', rows), null);
});

test('host must be a bare hostname', () => {
  assert.equal(cleanHost('WWW.BestBuy.com'), 'www.bestbuy.com');
  for (const bad of ['https://bestbuy.com', 'bestbuy.com/path', 'a b.com', 'bestbuy', '', null, 'user@bestbuy.com', 'bestbuy.com:8080']) assert.equal(cleanHost(bad), null);
});
