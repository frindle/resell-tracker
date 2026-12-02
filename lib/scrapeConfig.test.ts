import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  validateScrapeConfig, loadScrapeConfig, scrapeConfigEtag, etagMatches, scrapeConfigResponse,
} from './scrapeConfig.ts';

const site = (over: Record<string, unknown> = {}) => ({
  selectors: { row: 'div.row' }, labels: { open: 'Open' }, patterns: { total: 'Total\\s+(\\d+)' },
  urls: { home: 'https://example.com/' }, timeoutsMs: { waitMs: 1000 }, ...over,
});
const good = (over: Record<string, unknown> = {}) => ({ version: 3, sites: { demo: site() }, ...over });

function withSecret<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.EXTENSION_SHARED_SECRET;
  if (value === undefined) delete process.env.EXTENSION_SHARED_SECRET; else process.env.EXTENSION_SHARED_SECRET = value;
  try { return fn(); } finally { if (prev === undefined) delete process.env.EXTENSION_SHARED_SECRET; else process.env.EXTENSION_SHARED_SECRET = prev; }
}
const req = (headers: Record<string, string> = {}) => new Request('http://x/api/extension/scrape-config', { headers });

test('the checked-in config validates', () => {
  const raw = JSON.parse(readFileSync(new URL('../config/scrape-config.json', import.meta.url), 'utf8'));
  const r = validateScrapeConfig(raw);
  assert.equal(r.ok, true, r.ok ? '' : r.error);
  for (const k of ['amazon', 'costco', 'walmart', 'costcoEgift', 'bestbuyEgift', 'bigsky', 'cashbackmonitor', 'apiSpy']) assert.ok(raw.sites[k], `site ${k}`);
  assert.ok(raw.version >= 5, 'extension 2.0.0 reads its site data from version 5');
});

test('a well-formed config validates and is copied', () => {
  const r = validateScrapeConfig(good());
  assert.equal(r.ok, true);
});

test('validator rejects functions and non-string values', () => {
  assert.equal(validateScrapeConfig(good({ sites: { demo: site({ selectors: { row: () => 'x' } }) } })).ok, false);
  assert.equal(validateScrapeConfig(good({ sites: { demo: site({ labels: { open: 5 } }) } })).ok, false);
  assert.equal(validateScrapeConfig(good({ sites: { demo: site({ urls: { home: null } }) } })).ok, false);
  assert.equal(validateScrapeConfig(good({ sites: { demo: site({ patterns: { total: /x/ }}) } })).ok, false);
  assert.equal(validateScrapeConfig(good({ sites: { demo: site({ timeoutsMs: { waitMs: '1000' } }) } })).ok, false);
  assert.equal(validateScrapeConfig(good({ sites: { demo: site({ timeoutsMs: { waitMs: 1.5 } }) } })).ok, false);
  assert.equal(validateScrapeConfig(good({ sites: { demo: site({ timeoutsMs: { waitMs: -1 } }) } })).ok, false);
});

test('validator rejects regex sources that do not compile', () => {
  const r = validateScrapeConfig(good({ sites: { demo: site({ patterns: { bad: '(unclosed' } }) } }));
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.error, /demo\.patterns\.bad/);
});

test('validator rejects unknown top-level and site keys, bad versions and missing groups', () => {
  assert.equal(validateScrapeConfig(good({ extra: 1 })).ok, false);
  assert.equal(validateScrapeConfig(good({ sites: { demo: site({ scripts: {} }) } })).ok, false);
  assert.equal(validateScrapeConfig(good({ version: 0 })).ok, false);
  assert.equal(validateScrapeConfig(good({ version: 1.5 })).ok, false);
  assert.equal(validateScrapeConfig(good({ version: '2' })).ok, false);
  assert.equal(validateScrapeConfig({ version: 1 }).ok, false);
  assert.equal(validateScrapeConfig(null).ok, false);
  assert.equal(validateScrapeConfig([]).ok, false);
  const { urls: _u, ...noUrls } = site();
  assert.equal(validateScrapeConfig(good({ sites: { demo: noUrls } })).ok, false);
});

test('an invalid config logs one clear line and is not served', () => {
  const lines: string[] = [];
  const loaded = loadScrapeConfig({ version: 1, sites: {}, bogus: true }, m => lines.push(m));
  assert.equal(loaded.ok, false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[scrape-config\] INVALID/);
  assert.match(lines[0], /bogus/);
  const res = withSecret(undefined, () => scrapeConfigResponse(req(), loaded));
  assert.equal(res.status, 500);
});

test('ETag carries the version and changes with the content', () => {
  const a = loadScrapeConfig(good());
  const b = loadScrapeConfig(good({ sites: { demo: site({ selectors: { row: 'div.other' } }) } }));
  const c = loadScrapeConfig(good());
  assert.ok(a.ok && b.ok && c.ok);
  if (!a.ok || !b.ok || !c.ok) return;
  assert.match(a.etag, /^"3-[0-9a-f]{16}"$/);
  assert.notEqual(a.etag, b.etag);
  assert.equal(a.etag, c.etag);
  assert.equal(a.etag, scrapeConfigEtag(3, a.body));
});

test('etagMatches handles lists, weak tags and *', () => {
  assert.equal(etagMatches('"3-abc"', '"3-abc"'), true);
  assert.equal(etagMatches('W/"3-abc"', '"3-abc"'), true);
  assert.equal(etagMatches('"1-x", "3-abc"', '"3-abc"'), true);
  assert.equal(etagMatches('*', '"3-abc"'), true);
  assert.equal(etagMatches('"2-abc"', '"3-abc"'), false);
  assert.equal(etagMatches(null, '"3-abc"'), false);
});

test('200 with ETag, then 304 on If-None-Match, then 200 again for a stale tag', async () => {
  const loaded = loadScrapeConfig(good());
  assert.ok(loaded.ok);
  if (!loaded.ok) return;
  await withSecret(undefined, async () => {
    const first = scrapeConfigResponse(req(), loaded);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('ETag'), loaded.etag);
    assert.match(first.headers.get('Content-Type') ?? '', /application\/json/);
    assert.deepEqual(await first.json(), loaded.config);
    const again = scrapeConfigResponse(req({ 'If-None-Match': loaded.etag }), loaded);
    assert.equal(again.status, 304);
    assert.equal(again.headers.get('ETag'), loaded.etag);
    assert.equal(await again.text(), '');
    const stale = scrapeConfigResponse(req({ 'If-None-Match': '"2-0000000000000000"' }), loaded);
    assert.equal(stale.status, 200);
  });
});

test('auth: with a shared secret configured, a missing or wrong secret is 401 (even with a matching ETag)', () => {
  const loaded = loadScrapeConfig(good());
  assert.ok(loaded.ok);
  if (!loaded.ok) return;
  withSecret('s3cret', () => {
    assert.equal(scrapeConfigResponse(req(), loaded).status, 401);
    assert.equal(scrapeConfigResponse(req({ 'X-Extension-Secret': 'nope' }), loaded).status, 401);
    assert.equal(scrapeConfigResponse(req({ 'X-Extension-Secret': 'nope', 'If-None-Match': loaded.etag }), loaded).status, 401);
    assert.equal(scrapeConfigResponse(req({ 'X-Extension-Secret': 's3cret' }), loaded).status, 200);
    assert.equal(scrapeConfigResponse(req({ 'X-Extension-Secret': 's3cret', 'If-None-Match': loaded.etag }), loaded).status, 304);
  });
});

test('auth: an invalid config still answers 401 before 500 to an unauthenticated caller', () => {
  const loaded = loadScrapeConfig({ nope: 1 }, () => {});
  withSecret('s3cret', () => {
    assert.equal(scrapeConfigResponse(req(), loaded).status, 401);
    assert.equal(scrapeConfigResponse(req({ 'X-Extension-Secret': 's3cret' }), loaded).status, 500);
  });
});

// ---- site data the extension reads from here since 2.0.0 ----
// Extension 2.0.0 moved its last built-in site data (addresses, selectors,
// response keys, patterns) into this file. These checks pin the values to what
// the extension used before, on synthetic samples, so an edit here that would
// change which requests go to which site fails CI. The extension also refuses
// any address that is not https on the site's own domain.

interface Site { selectors: Record<string, string>; labels: Record<string, string>; patterns: Record<string, string>; urls: Record<string, string>; timeoutsMs: Record<string, number> }
const SITES = (): Record<string, Site> => (JSON.parse(readFileSync(new URL('../config/scrape-config.json', import.meta.url), 'utf8')) as { sites: Record<string, Site> }).sites;
const fill = (t: string, vars: Record<string, string>) => t.replace(/\{(\w+)\}/g, (m, k: string) => (Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : m));

// The order-list query extension 1.x sent (built in until 2.0.0).
const LEGACY_ORDER_QUERY = `query getOnlineOrders($startDate:String!, $endDate:String!, $pageNumber:Int, $pageSize:Int, $warehouseNumber:String!) {
  getOnlineOrders(startDate:$startDate, endDate:$endDate, pageNumber:$pageNumber, pageSize:$pageSize, warehouseNumber:$warehouseNumber) {
    pageNumber
    pageSize
    totalNumberOfRecords
    bcOrders {
      orderHeaderId
      orderPlacedDate: orderedDate
      orderNumber: sourceOrderNumber
      orderTotal
      warehouseNumber
      status
      orderLineItems {
        itemDescription
        status
        carrierItemCategory
        shipment {
          trackingNumber
          carrierName
        }
      }
    }
  }
}`;

// The domain each site's addresses must stay on (the extension fixes these in code).
const SITE_DOMAINS: Record<string, string> = {
  amazon: 'amazon.com', costco: 'costco.com', walmart: 'walmart.com', bigsky: 'bigskybuyers.com', cashbackmonitor: 'cashbackmonitor.com',
};

test('every full address is https on its own site', () => {
  for (const [name, site] of Object.entries(SITES())) {
    for (const [k, v] of Object.entries(site.urls)) {
      if (!/^[a-z]+:/i.test(v)) continue; // hosts, paths and hash routes
      const domain = SITE_DOMAINS[name];
      assert.ok(domain, `${name}.urls.${k}: add the site's domain to SITE_DOMAINS`);
      const u = new URL(fill(v, {}).replace(/\{\w+\}/g, '0'));
      assert.equal(u.protocol, 'https:', `${name}.urls.${k}`);
      assert.ok(u.hostname === domain || u.hostname.endsWith(`.${domain}`), `${name}.urls.${k} is on ${u.hostname}`);
    }
  }
});

test('address templates fill to the addresses the extension used before', () => {
  const s = SITES();
  assert.equal(s.amazon.urls.ordersStart, 'https://www.amazon.com/your-orders/orders?timeFilter=last30');
  const n = '000-0000000-0000001';
  assert.equal(fill(s.amazon.urls.orderDetail, { orderNumber: encodeURIComponent(n) }), `https://www.amazon.com/gp/your-account/order-details?orderID=${encodeURIComponent(n)}`);
  assert.equal(s.walmart.urls.orders, 'https://www.walmart.com/orders');
  assert.equal(fill(s.walmart.urls.orderDetail, { orderNumber: '2000000000000' }), 'https://www.walmart.com/orders/2000000000000');
  assert.equal(s.costco.urls.orders, 'https://www.costco.com/myaccount/');
  assert.equal(fill(s.costco.urls.orderDetail, { orderNumber: '000123456' }), `https://www.costco.com/myaccount/#/app/${s.costco.labels.appId}/orderdetails/000123456`);
  assert.equal(s.costco.labels.appId, '4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf');
  assert.equal(s.costco.urls.graphql, 'https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql');
  assert.ok(s.costco.urls.graphql.includes(s.costco.urls.apiHost) && s.costco.urls.graphql.includes(s.costco.urls.graphqlPath));

  const b = s.bigsky;
  const input = encodeURIComponent(JSON.stringify({ '0': { json: null, meta: { values: ['undefined'] } } }));
  assert.equal(encodeURIComponent(b.labels.batchInput), input);
  assert.equal(fill(b.urls.trpc, { procedure: b.labels.scanProcedure, input: encodeURIComponent(b.labels.batchInput) }), `https://www.bigskybuyers.com/api/trpc/scan.getScanByUser?batch=1&input=${input}`);
  assert.equal(fill(b.urls.trpc, { procedure: b.labels.notCheckedInProcedure, input: encodeURIComponent(b.labels.batchInput) }), `https://www.bigskybuyers.com/api/trpc/tracking.getNotCheckedInTracking?batch=1&input=${input}`);

  const c = s.cashbackmonitor;
  for (const merchant of ['Example Store', 'B&H Photo', "Shopper's Place"]) {
    const slug = merchant.toLowerCase().replace(/\s+/g, '-').replace(new RegExp(c.patterns.slugDrop, 'g'), '');
    const legacySlug = merchant.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
    assert.equal(fill(c.urls.store, { slug, vendor: encodeURIComponent(merchant) }), `https://www.cashbackmonitor.com/cashback-store/${legacySlug}/?vendor=${encodeURIComponent(merchant)}`);
  }
  assert.equal(c.timeoutsMs.scrapeMs, 15000);
});

test('Costco GraphQL: the same headers in the same order, the same query and response keys', () => {
  const co = SITES().costco;
  assert.deepEqual(JSON.parse(co.labels.graphqlHeaders), [
    ['content-type', 'application/json-patch+json'],
    ['costco-x-authorization', 'Bearer {token}'],
    ['costco-x-wcs-clientid', '{clientId}'],
    ['costco.env', 'ecom'],
    ['costco.service', 'restOrders'],
    ['client-identifier', '{uuid}'],
  ]);
  assert.equal(co.labels.authHeader.toLowerCase(), 'costco-x-authorization');
  assert.equal(co.labels.clientIdHeader.toLowerCase(), 'costco-x-wcs-clientid');
  assert.equal(co.labels.ordersQuery, LEGACY_ORDER_QUERY);
  assert.deepEqual(
    [co.labels.orderListKey, co.labels.orderDetailsKey, co.labels.receiptsKey, co.labels.detailOrderNumberField, co.labels.receiptIdField],
    ['getOnlineOrders', 'getOrderDetails', 'receiptsWithCounts', 'orderNumber', 'transactionBarcode'],
  );
  assert.equal(co.selectors.dateFilter, '#Showing');
  assert.deepEqual([co.timeoutsMs.dateFilterWaitMs, co.timeoutsMs.dateFilterPollMs, co.timeoutsMs.dateFilterPauseMs], [8000, 200, 400]);
});

test('patterns behave like the literals the extension used before', () => {
  const s = SITES();
  const re = (site: string, name: string, flags = '') => new RegExp(s[site].patterns[name], flags);

  const skip = new Set(['cancelled', 'canceled']);
  for (const v of ['cancelled', 'canceled', 'not cancelled', 'shipped', '']) assert.equal(re('costco', 'skipStatus').test(v), skip.has(v), v);
  const digital = new Set(['electronic delivery service', 'email delivery', 'email']);
  for (const v of ['electronic delivery service', 'email delivery', 'email', 'emails', 'ups', '']) assert.equal(re('costco', 'digitalCarrier').test(v), digital.has(v), v);
  const signIn = /signin\.costco\.com|\/logon|LogonForm|\/login/i;
  for (const v of ['https://signin.costco.com/x', 'https://www.costco.com/LogonForm', 'https://www.costco.com/myaccount/#/app/a/orderlist']) assert.equal(re('costco', 'signInUrl', 'i').test(v), signIn.test(v), v);
  const notACard = /coupon|shop\s*card|gift|cash|stored\s*value|membership/i;
  for (const v of ['Visa', 'Costco Shop Card', 'Executive Membership Reward', 'Stored Value', 'Mastercard']) assert.equal(re('costco', 'notACard', 'i').test(v), notACard.test(v), v);
  const period = /^(\d{4})\s+(\w+)\s*-\s*(\w+)$/;
  for (const v of ['2026 September - November', 'Last 3 Months', '2026 March-May']) assert.deepEqual(v.match(re('costco', 'dateFilterOption')), v.match(period), v);

  const legacyGroup = (u: string) => (/cardcenter\.cc/i.test(u) ? 'CC' : /buyinggroup\.com|prod\.buyinggroup\.com/i.test(u) ? 'BG' : /bfmr\.com/i.test(u) ? 'BFMR' : /bigskybuyers\.com/i.test(u) ? 'BigSky' : null);
  const group = (u: string) => {
    for (const [p, g] of [['cardcenterUrl', 'CC'], ['buyinggroupUrl', 'BG'], ['bfmrUrl', 'BFMR'], ['bigskyUrl', 'BigSky']] as const) if (re('apiSpy', p, 'i').test(u)) return g;
    return null;
  };
  const write = /buyinggroup\.com.*\/v1\/commitment\/(edit|create|delete|update|cancel)/i;
  for (const u of ['https://api.cardcenter.cc/v1/cards', 'https://prod.buyinggroup.com/v1/commitment/edit/5', 'https://www.buyinggroup.com/v1/commitment/view/5', 'https://api.bfmr.com/api/deals', 'https://www.bigskybuyers.com/api/trpc/x', 'https://www.example.com/v1/commitment/edit']) {
    assert.equal(group(u), legacyGroup(u), u);
    assert.equal(re('apiSpy', 'bgCommitmentWrite', 'i').test(u), write.test(u), u);
  }

  for (const p of ['/cashback-store/example-store/', '/other/page']) assert.deepEqual(p.match(re('cashbackmonitor', 'storePath'))?.[1], p.match(/\/cashback-store\/([^/]+)/)?.[1], p);
  for (const v of ['n/a', 'N/A', '5%', 'N/a']) assert.equal(re('cashbackmonitor', 'noRate').test(v), v === 'n/a' || v === 'N/A', v);
});
