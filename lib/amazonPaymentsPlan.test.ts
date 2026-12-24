// The amazonPayments plan in config/plans.json: validates, reads at most 5 pages, posts page text to the named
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

test('the plan reads at most 5 pages as text, one amazon-page post each, and stops on sign-in or a checkpoint', () => {
  const all = walk(plan.steps);
  const posts = all.filter(s => s.do === 'post');
  assert.equal(posts.length, PAYMENTS_PAGES);
  for (const p of posts) {
    assert.equal(p.to, 'amazon-page');
    assert.equal(p.data?.kind, 'payments');
    assert.match(p.data?.html ?? '', /^\{page\d\.text\}$/);
  }
  assert.equal(all.filter(s => s.do === 'click').length, PAYMENTS_PAGES - 1);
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

test('each page wait sees the card styles and order numbers the parser reads, not a bare page shell', () => {
  type Wait = { id?: string; do: string; until?: { any?: { text?: string }[] } };
  const waits = (walk(plan.steps) as Wait[]).filter(s => s.do === 'wait' && /^ready\d$/.test(s.id ?? ''));
  assert.equal(waits.length, PAYMENTS_PAGES);
  for (const w of waits) {
    const re = new RegExp(w.until?.any?.[0]?.text ?? '^$', 'i');
    for (const s of ['Visa ending in 4444', 'Prime Visa ****4444', 'Visa •••• 4444', 'Order #111-0000000-0000007', 'No transactions']) assert.match(s, re);
    assert.doesNotMatch('Your Payments Transactions', re);
  }
});

test('each page is scrolled to the bottom and settles before it is read, and a missing Next neither fails nor stops the run', () => {
  // The page's next-page control shows no words, and a click finds a control by a selector or by its visible text only.
  // So Next is found by its attributes or its exact text. A missed Next is optional: the same list is read again after
  // a scroll (a list that loads rows as it scrolls grows), and rows already stored are skipped.
  type S = { id?: string; do: string; to?: string; optional?: boolean; selector?: string; clickable?: string; orText?: string; when?: unknown; then?: (S & { value?: unknown })[]; else?: S[] };
  const top = plan.steps as S[];
  const at = (id: string) => top.findIndex(s => s.id === id);
  for (let n = 1; n <= PAYMENTS_PAGES; n++) {
    const [c, sc, se, r] = [at(`checkpoint${n}`), at(`scroll${n}`), at(`settle${n}`), at(`read${n}`)];
    assert.ok(c >= 0 && c < sc && sc < se && se < r, `page ${n}: checkpoint, scroll, settle, read`);
    assert.equal(top[sc].to, 'bottom');
    assert.equal(top[se].do, 'pause');
  }
  const all = walk(plan.steps) as S[];
  for (const c of all.filter(s => s.do === 'click')) {
    assert.equal(c.optional, true);
    // A substring match would take "Nextdoor" or "Next day delivery": the text must be the whole label.
    assert.equal('clickable' in c, false);
    const re = new RegExp(c.orText ?? '^$', 'i');
    for (const t of ['Next', 'Next page', ' Next Page › ']) assert.match(t, re);
    for (const t of ['Nextdoor', 'Next day delivery', 'Previous page']) assert.doesNotMatch(t, re);
    // The click refuses a control with no name, and a refused click fails the run: every candidate carries one.
    for (const part of (c.selector ?? '').split(/,\s*/)) assert.match(part, /aria-label|title|aria-labelledby/, part);
  }
  assert.equal(all.some(s => s.do === 'stop'), false);
  assert.equal(all.filter(s => s.do === 'if').some(s => JSON.stringify(s.when).includes('clickable')), false);
  // Page 1's probes only note which kind of pager the page has (a step id in the run's trace), after the post.
  const probes = top.filter(s => /^probe/.test(s.id ?? ''));
  assert.ok(probes.length > 0);
  for (const p of probes) {
    assert.ok(at(p.id!) > at('post1') && at(p.id!) < at('next1'), `${p.id} sits between post1 and next1`);
    assert.equal(p.else, undefined);
    assert.ok((p.then ?? []).length === 1 && p.then!.every(t => t.do === 'set' && t.value === true), `${p.id} only sets a flag`);
  }
});
