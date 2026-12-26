// The amazonPayments plan in config/plans.json: validates, reads the list at most 5 times, posts page text to the named
// amazon-page endpoint, stops on a sign-in or checkpoint, and its page is not blocked by the URL deny filter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validatePlanFile } from './stepPlan.ts';
import { checkInputs, validatePlan2, urlDenied, INTERPRETER_VERSION, PLAN2_CAPS, type Plan2 } from './plan2.ts';
import { PAYMENTS_PLAN, PAYMENTS_PAGES, PAYMENTS_URL } from './amazonVisitPlan.ts';
import { parseAmazonPayments } from './amazonPayments.ts';

const raw = JSON.parse(readFileSync(new URL('../config/plans.json', import.meta.url), 'utf8'));
const plan = raw.plans[PAYMENTS_PLAN];
type Step = { do: string; to?: string; code?: string; data?: { kind?: string; html?: string }; then?: Step[]; else?: Step[] };
const walk = (steps: Step[], out: Step[] = []): Step[] => { for (const s of steps) { out.push(s); walk(s.then ?? [], out); walk(Array.isArray(s.else) ? s.else : [], out); } return out; };

test('the amazonPayments plan validates and is served as available', () => {
  const r = validatePlanFile(raw);
  assert.equal(r.ok, true, r.ok ? '' : r.reason);
  const f = (r as { file: { plans2: Record<string, Plan2>; unavailable: Record<string, string> } }).file;
  assert.ok(f.plans2[PAYMENTS_PLAN], JSON.stringify(f.unavailable));
  assert.equal(validatePlan2(plan).ok, true);
});

test('a post to the named amazon-page endpoint needs interpreter 4, which the plan asks for', () => {
  assert.ok(plan.minInterpreter >= 4 && plan.minInterpreter <= INTERPRETER_VERSION);
  const noMin = JSON.parse(JSON.stringify(plan)); noMin.minInterpreter = 3;
  assert.equal(validatePlan2(noMin).ok, false);
});

test('the plan reads the list at most 5 times as text, one amazon-page post each, and stops on sign-in or a checkpoint', () => {
  const all = walk(plan.steps);
  const posts = all.filter(s => s.do === 'post');
  assert.equal(posts.length, PAYMENTS_PAGES);
  for (const p of posts) {
    assert.equal(p.to, 'amazon-page');
    assert.equal(p.data?.kind, 'payments');
    assert.match(p.data?.html ?? '', /^\{page\d\.text\}$/);
  }
  // Nothing on the page is clicked: a row opens its details, and the list grows by scrolling.
  assert.equal(all.some(s => s.do === 'click'), false);
  assert.equal(all.filter(s => s.do === 'open').length, 1);
  assert.deepEqual(plan.hosts, ['www.amazon.com']);
  const codes = all.filter(s => s.do === 'fail').map(s => s.code);
  assert.ok(codes.includes('checkpoint') && codes.includes('signed-out'));
  // Page text is capped at 100,000 characters by the reader: well under the post cap.
  assert.ok(100_000 < PLAN2_CAPS.postData);
});

test('the Your Payments page passes the URL deny filter and the input check; other pages do not', () => {
  assert.equal(urlDenied(PAYMENTS_URL), false);
  assert.equal(urlDenied(`${PAYMENTS_URL}?transactionTag=111-0000000-0000001`), false);
  assert.equal(checkInputs(plan as Plan2, { pageUrl: PAYMENTS_URL }).ok, true);
  assert.equal(checkInputs(plan as Plan2, { pageUrl: 'https://www.amazon.com/gp/css/order-details' }).ok, false);
});

test('page text the plan posts parses into charge rows', () => {
  const text = 'Your Payments\nNovember 20, 2026\nVisa ending in 4444\n-$12.34\nOrder #111-0000000-0000007\nNext page';
  assert.equal(parseAmazonPayments(text, new Date('2026-12-01T12:00:00Z')).rows.length, 1);
});

test('the first wait sees the card styles and order numbers the parser reads, not a bare page shell', () => {
  type Wait = { id?: string; until?: { any?: { text?: string }[] } };
  const w = (plan.steps as Wait[]).find(s => s.id === 'ready1');
  const re = new RegExp(w?.until?.any?.[0]?.text ?? '^$', 'i');
  for (const s of ['Visa ending in 4444', 'Prime Visa ****4444', 'Visa •••• 4444', 'Order #111-0000000-0000007', 'No transactions']) assert.match(s, re);
  assert.doesNotMatch('Your Payments Transactions', re);
});

test('each later read first scrolls the last row into view and waits for more rows; a list with no more rows ends the run', () => {
  // The list sits in its own scroll box and loads 10 more rows when that box reaches its end. Earlier rows stay, so
  // each read holds all rows so far and the tracker skips the ones it has. Scrolling the window does not move the box.
  type S = { id?: string; do: string; to?: string; show?: boolean; optional?: boolean; until?: { any?: { count?: { selector: string; min?: number } }[] }; when?: { count?: { selector: string; max?: number } }; then?: S[] };
  const top = plan.steps as S[];
  const at = (id: string) => top.findIndex(s => s.id === id);
  const row = 'a[data-testid="transaction-link"]';
  for (let n = 2; n <= PAYMENTS_PAGES; n++) {
    const order = ['post' + (n - 1), 'end' + n, 'scroll' + n, 'ready' + n, 'signedOut' + n, 'checkpoint' + n, 'settle' + n, 'read' + n, 'post' + n].map(at);
    assert.ok(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), `read ${n}: ${order}`);
    assert.equal(top[at('scroll' + n)].to, `div:has(> ${row}):not(:has(+ div > ${row}))`);
    const w = top[at('ready' + n)];
    assert.deepEqual(w.until?.any?.[0]?.count, { selector: row, min: 10 * (n - 1) + 1 });
    // The page opens in a minimized window, where a browser may not report the scroll: the wait then shows it once.
    assert.equal(w.show, true);
    assert.equal(w.optional, true);
    // One order's own payments page has a row or two: it must not wait, or come to the front, for rows that never come.
    assert.deepEqual(top[at('end' + n)].when?.count, { selector: row, max: 10 * (n - 1) - 1 });
    assert.deepEqual(top[at('end' + n)].then?.map(s => s.do), ['stop']);
  }
});
