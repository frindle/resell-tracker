// The Buy today page check: what a product page's stock and price mean, which result a command may save, one page at a time,
// and the signed productCheck plan that reads the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validatePlanFile } from '../stepPlan.ts';
import { checkInputs, validatePlan2, urlDenied, type Plan2 } from '../plan2.ts';
import { applyChecks, checkedAsin, checksMustStop, FRESH_MS, oneCheckAtATime, parseCheck, PRODUCT_PLAN, PRODUCT_PLAN_MARK, productPayload } from './check.ts';
import type { DealIn } from './plan.ts';

const NOW = new Date('2026-12-28T18:00:00Z');
const AT = NOW.getTime();
const ASIN = 'B0TEST0001';
const PAGE = `https://www.amazon.com/dp/${ASIN}`;
const run = (asin = ASIN, status = 'running') => ({ type: 'RUN_PLAN', payload: productPayload(asin), status });

test('a page that can be bought gives stock and price; the one-time price beats the subscription price', () => {
  assert.deepEqual(parseCheck({ state: 'buy', whole: '1,299', cents: '99', oneWhole: null, oneCents: null, availability: 'In Stock' }, AT), { price: 1299.99, inStock: true, at: AT });
  assert.equal(parseCheck({ state: 'buy', whole: '95', cents: '00', oneWhole: '100', oneCents: '50', availability: null }, AT).price, 100.5);
});

test('out of stock wins over a buy button, and a page that says nothing stays unknown', () => {
  for (const availability of ['Currently unavailable.', 'Temporarily out of stock.', 'Available from these sellers.']) assert.equal(parseCheck({ state: 'buy', availability }, AT).inStock, false);
  assert.equal(parseCheck({ state: 'gone', availability: null }, AT).inStock, false);
  assert.deepEqual(parseCheck({ state: 'none', whole: '12', cents: null, availability: '' }, AT), { price: null, inStock: null, at: AT });
});

test('only a running productCheck for that very page may save a result', () => {
  assert.deepEqual(checkedAsin(run(), { pageUrl: PAGE }), { asin: ASIN });
  const refused = [
    checkedAsin(null, { pageUrl: PAGE }), checkedAsin(run(ASIN, 'done'), { pageUrl: PAGE }), checkedAsin(run('B0TEST0002'), { pageUrl: PAGE }),
    checkedAsin({ ...run(), type: 'TRACK_AMAZON' }, { pageUrl: PAGE }), checkedAsin(run(), { pageUrl: 'https://www.amazon.com/' }), checkedAsin(run(), {}),
  ];
  for (const r of refused) assert.ok('error' in r);
});

test('a check replaces the group’s price and stock for an hour, also behind a shortlink', () => {
  const deal = { offers: [{ store: 'Amazon', url: 'https://short.example/x', price: 100, inStock: null }, { store: 'Walmart', url: 'https://shop.example/x', price: 90, inStock: null }] } as unknown as DealIn;
  const linkOf = (u: string) => (u.includes('short.example') ? PAGE : u);
  const checks = { [ASIN]: { price: 104, inStock: true, at: AT } };
  const [amazon, walmart] = applyChecks([deal], checks, NOW, linkOf)[0].offers;
  assert.deepEqual([amazon.price, amazon.inStock, amazon.checkedAt], [104, true, AT]);
  assert.deepEqual(walmart, deal.offers[1]);
  assert.deepEqual(applyChecks([deal], checks, new Date(AT + FRESH_MS), linkOf)[0].offers[0], deal.offers[0]);
  // Half an answer is used, but the row is not called checked.
  const half = applyChecks([deal], { [ASIN]: { price: null, inStock: true, at: AT } }, NOW, linkOf)[0].offers[0];
  assert.deepEqual([half.price, half.inStock, half.checkedAt], [100, true, undefined]);
});

test('one page is handed out per poll, other commands are untouched, and a robot check or sign-in stops the rest', () => {
  const other = { type: 'RUN_PLAN', payload: '{"plan":"trackCarrier","inputs":{}}' };
  const sync = { type: 'SYNC_AMAZON', payload: null };
  assert.deepEqual(oneCheckAtATime([other, run(), run('B0TEST0002'), sync]), [other, run(), sync]);
  assert.ok(productPayload(ASIN).includes(PRODUCT_PLAN_MARK));
  assert.equal(checksMustStop(run(), { error: 'checkpoint at checkpointFail' }), true);
  assert.equal(checksMustStop(run(), { error: 'signed-out at signedOutFail' }), true);
  assert.equal(checksMustStop(run(), { error: 'page-timeout at ready' }), false);
  assert.equal(checksMustStop(run(), null), false);
  assert.equal(checksMustStop(other, { error: 'checkpoint at x' }), false);
});

type Step = { id: string; do: string; when?: unknown; code?: string; data?: Record<string, string>; fields?: Record<string, unknown>; then?: Step[]; else?: Step[] };
const walk = (steps: Step[], out: Step[] = []): Step[] => { for (const s of steps) { out.push(s); walk(s.then ?? [], out); walk(Array.isArray(s.else) ? s.else : [], out); } return out; };

test('the productCheck plan validates, opens one product page, clicks nothing, and posts every field the reader wants', () => {
  const raw = JSON.parse(readFileSync(new URL('../../config/plans.json', import.meta.url), 'utf8'));
  const r = validatePlanFile(raw);
  assert.equal(r.ok, true, r.ok ? '' : r.reason);
  const f = (r as { file: { plans2: Record<string, Plan2>; unavailable: Record<string, string> } }).file;
  assert.ok(f.plans2[PRODUCT_PLAN], JSON.stringify(f.unavailable));
  const plan = raw.plans[PRODUCT_PLAN];
  assert.equal(validatePlan2(plan).ok, true);
  const all = walk(plan.steps);
  assert.equal(all.filter(s => s.do === 'open').length, 1);
  assert.equal(all.some(s => ['click', 'fill', 'select', 'key'].includes(s.do)), false);
  assert.deepEqual(all.filter(s => s.do === 'fail').map(s => s.code).sort(), ['checkpoint', 'page-timeout', 'signed-out']);
  // Some product pages have no stock line at all: that is "not confirmed", not a failure. Only a page that never loaded fails.
  assert.equal((all.find(s => s.id === 'ready') as { optional?: boolean }).optional, true);
  assert.match(JSON.stringify(all.find(s => s.id === 'neverLoaded')!.when), /^\{"not":\{"any":\[\{"exists":"#productTitle, /);
  assert.deepEqual(Object.keys(all.find(s => s.do === 'post')!.data!).sort(), ['availability', 'cents', 'oneCents', 'oneWhole', 'pageUrl', 'state', 'whole']);
  // A review saying "not a robot" must not count as a robot check, which would also pause the Amazon sync.
  assert.match(JSON.stringify(all.find(s => s.id === 'checkpoint')!.when), /"not":\{"exists":"#productTitle"\}/);
  const { inputs } = JSON.parse(productPayload(ASIN));
  assert.equal(urlDenied(PAGE), false);
  assert.equal(checkInputs(plan as Plan2, inputs).ok, true);
  assert.equal(checkInputs(plan as Plan2, { pageUrl: 'https://www.amazon.com/gp/cart/view.html' }).ok, false);
});
