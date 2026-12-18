import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bestForHost, cleanHost } from './portalForHost.ts';
import { latestRatesAt, type PortalRateRow } from './portalPicker.ts';

const rows = [
  { id: 1, merchant: 'Best Buy', category: '', portal: 'TopCashback', rate: '2%', clickUrl: 'https://portal.example/topcashback/bestbuy', ratesAt: '2026-12-03T00:00:00.000Z' },
  { id: 2, merchant: 'Best Buy', category: '', portal: 'Rebates', rate: '4%', clickUrl: null, ratesAt: '2026-12-03T00:00:00.000Z' },
  { id: 3, merchant: 'Best Buy', category: '', portal: 'Rakuten', rate: '8%', clickUrl: null, ratesAt: '2026-12-03T00:00:00.000Z' },
  { id: 4, merchant: 'Target', category: '', portal: 'Rebates', rate: 'Excluded', clickUrl: null, ratesAt: '2026-12-02T00:00:00.000Z' },
];

test('best is the highest cash rate, with a go link and the newest update', () => {
  const r = bestForHost('www.bestbuy.com', rows);
  assert.equal(r?.merchant, 'Best Buy');
  assert.deepEqual(r?.best, { portal: 'Rebates', rate: '4%', clickUrl: null });
  assert.equal(r?.goUrl, '/go?url=https%3A%2F%2Fwww.bestbuy.com%2F&src=ext&merchant=Best+Buy');
  assert.equal(r?.asOf, '2026-12-03T00:00:00.000Z');
});

test('rates lists every usable portal best first, with its own link and age; excluded and ignored are left out', () => {
  const r = bestForHost('www.bestbuy.com', rows);
  assert.deepEqual(r?.rates.map(x => x.portal), ['Rebates', 'TopCashback', 'Rakuten']);
  assert.equal(r?.rates[0].rate, '4%');
  assert.equal(r?.rates[1].clickUrl, 'https://portal.example/topcashback/bestbuy');
  assert.equal(r?.rates[2].ratesAt, '2026-12-03T00:00:00.000Z');
  assert.deepEqual(r?.best, { portal: 'Rebates', rate: '4%', clickUrl: null });
  assert.deepEqual(bestForHost('bestbuy.com', rows, ['rebates'])?.rates.map(x => x.portal), ['TopCashback', 'Rakuten']);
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

test('asOf is the newest ratesAt; a link edit (newer updatedAt) does not move it', () => {
  const touched = rows.map(r => ({ ...r, updatedAt: '2026-12-05T00:00:00.000Z' })) as typeof rows;
  assert.equal(bestForHost('www.bestbuy.com', touched)?.asOf, '2026-12-03T00:00:00.000Z');
  assert.equal(latestRatesAt(touched, 'best buy'), Date.parse('2026-12-03T00:00:00.000Z'));
  assert.equal(latestRatesAt([{ id: 9, merchant: 'Best Buy', category: '', portal: 'X', rate: '1%' }], 'Best Buy'), null);
});

test('click-url route never writes ratesAt; bulk refresh and manual add do', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.doesNotMatch(src('../app/api/portal-rates/click-url/route.ts'), /ratesAt/);
  assert.match(src('../app/api/portal-rates/bulk/route.ts'), /update: \{ rate: r, ratesAt: now, manual: false \}/);
  assert.match(src('../app/api/portal-rates/route.ts'), /ratesAt: new Date\(\)/);
});

test('migration seeds ratesAt from updatedAt for existing rows', () => {
  const sql = readFileSync(new URL('../prisma/migrations/20261231020000_portal_rate_rates_at/migration.sql', import.meta.url), 'utf8');
  assert.match(sql, /UPDATE "PortalRate" SET "ratesAt" = "updatedAt"/);
});

test('for-host resolves the user like the other extension routes', () => {
  const s = readFileSync(new URL('../app/api/portal-rates/for-host/route.ts', import.meta.url), 'utf8');
  assert.match(s, /resolveExtensionUserId\(req, await getSessionUserId\(\)\)/);
});

test('asOf and the pick come from the row shown: a row the latest refresh did not carry is stale, not best', () => {
  const stale: PortalRateRow[] = [
    { id: 1, merchant: 'Best Buy', category: '', portal: 'Rakuten', rate: '9%', ratesAt: '2026-06-01T00:00:00.000Z' }, // portal dropped it months ago
    { id: 2, merchant: 'Best Buy', category: '', portal: 'Rebates', rate: '3%', ratesAt: '2026-12-03T00:00:00.000Z' },
    { id: 3, merchant: 'Best Buy', category: '', portal: 'TopCashback', rate: '2%', ratesAt: '2026-12-03T00:00:00.000Z' },
  ];
  const r = bestForHost('www.bestbuy.com', stale);
  assert.equal(r?.best.portal, 'Rebates');
  assert.equal(r?.asOf, '2026-12-03T00:00:00.000Z');
  // Only old rows (no fresh refresh at all): the age is that row's own.
  const old = bestForHost('www.bestbuy.com', [stale[0]]);
  assert.equal(old?.asOf, '2026-06-01T00:00:00.000Z');
});

test('bulk refresh stamps every row of a post with one timestamp', () => {
  const s = readFileSync(new URL('../app/api/portal-rates/bulk/route.ts', import.meta.url), 'utf8');
  assert.match(s, /const now = new Date\(\);/);
  assert.match(s, /create: \{[^}]*ratesAt: now, manual: false \}/);
});

test('bulk route requires the same extension or session auth as the other extension write routes', () => {
  const s = readFileSync(new URL('../app/api/portal-rates/bulk/route.ts', import.meta.url), 'utf8');
  assert.match(s, /resolveExtensionUserId\(req, await getSessionUserId\(\)\) == null/);
  assert.match(s, /status: 401/);
});

test('asOf is the best row\'s own ratesAt, even when a sibling row from the same refresh is a little newer', () => {
  const r = bestForHost('www.bestbuy.com', [
    { id: 1, merchant: 'Best Buy', category: '', portal: 'Rebates', rate: '5%', ratesAt: '2026-12-03T00:00:00.000Z' },
    { id: 2, merchant: 'Best Buy', category: '', portal: 'TopCashback', rate: '2%', ratesAt: '2026-12-03T00:20:00.000Z' },
  ]);
  assert.equal(r?.best.portal, 'Rebates');
  assert.equal(r?.asOf, '2026-12-03T00:00:00.000Z');
});

test('manual flag: the add form sets it, the bulk upsert clears it in update and create', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.match(src('../app/api/portal-rates/route.ts'), /ratesAt: new Date\(\), manual: true/);
  const bulk = src('../app/api/portal-rates/bulk/route.ts');
  assert.match(bulk, /update: \{ rate: r, ratesAt: now, manual: false \}/);
  assert.match(bulk, /create: \{[^}]*manual: false \}/);
  assert.match(src('../prisma/schema.prisma'), /model PortalRate \{[^}]*manual\s+Boolean\s+@default\(false\)/);
});
