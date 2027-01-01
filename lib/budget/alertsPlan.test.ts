// alertsPlan.ts: which budget alerts go out, and what the text may say. All data is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planBudgetAlerts, pruneTold, unusualCharges, type AlertInput } from './alertsPlan.ts';
import type { BudgetPrefs, Slice } from './types.ts';

const prefs = (alerts: Partial<BudgetPrefs['alerts']> = {}): BudgetPrefs => ({
  alerts: { over: true, near: false, unusual: false, priceRise: true, billShort: true, ...alerts },
  skipAccounts: [], flipAccounts: [], forecastVariable: true, forecastCards: true, autoSort: true, start: null, halfStores: [],
});
const NOON = new Date('2026-12-15T20:00:00Z'); // 12:00 in LA
const base = (o: Partial<AlertInput> = {}): AlertInput => ({
  now: NOON, prefs: prefs(), month: '2026-12', over: [{ categoryId: 7, spentCents: 40001, availableCents: 40000 }],
  unusual: [], priceRises: [], billShort: [], told: {}, sentOn: null, armed: true, ...o,
});

test('over: once per month, exact text', () => {
  const r = planBudgetAlerts(base());
  assert.equal(r.message?.text, '1 category is over its limit');
  assert.equal(r.message?.title, 'Budget');
  assert.deepEqual(r.message?.keys, ['over:7:2026-12']);
  assert.equal(planBudgetAlerts(base({ told: { 'over:7:2026-12': '2026-12-15' } })).message, null);
  assert.equal(planBudgetAlerts(base({ over: [{ categoryId: 7, spentCents: 40000, availableCents: 40000 }] })).message, null);
});

test('first run seeds every true key and sends nothing', () => {
  const r = planBudgetAlerts(base({ armed: false, priceRises: [{ key: 'streamo|out', toCents: 1799 }] }));
  assert.equal(r.message, null);
  assert.deepEqual(r.seed, ['over:7:2026-12', 'price:streamo|out:1799']);
});

test('nothing outside 09:00-21:00 LA, nothing twice on one LA day', () => {
  assert.equal(planBudgetAlerts(base({ now: new Date('2026-12-15T16:59:00Z') })).message, null); // 08:59
  assert.equal(planBudgetAlerts(base({ now: new Date('2026-12-16T05:00:00Z') })).message, null); // 21:00
  assert.equal(planBudgetAlerts(base({ sentOn: '2026-12-15' })).message, null);
  assert.ok(planBudgetAlerts(base({ sentOn: '2026-12-14' })).message);
});

test('near is off by default, on at 90 percent and not when over', () => {
  const o = [{ categoryId: 1, spentCents: 9000, availableCents: 10000 }, { categoryId: 2, spentCents: 8999, availableCents: 10000 }, { categoryId: 3, spentCents: 10001, availableCents: 10000 }];
  assert.equal(planBudgetAlerts(base({ over: o.slice(0, 2), prefs: prefs() })).message, null);
  const r = planBudgetAlerts(base({ over: o, prefs: prefs({ over: false, near: true }) }));
  assert.equal(r.message?.text, '1 category is close to its limit');
  assert.deepEqual(r.message?.keys, ['near:1:2026-12']);
});

test('every kind, in order, with counts and fixed words only', () => {
  const r = planBudgetAlerts(base({
    prefs: prefs({ near: true, unusual: true }),
    over: [{ categoryId: 1, spentCents: 5, availableCents: 1 }, { categoryId: 2, spentCents: 5, availableCents: 1 }, { categoryId: 3, spentCents: 9, availableCents: 10 }],
    unusual: [{ txnId: 1, amountCents: 50000, medianCents: 5000 }, { txnId: 2, amountCents: 60000, medianCents: 5000 }],
    priceRises: [{ key: 'streamo|out', toCents: 1799 }], billShort: [{ key: 'rent|out', dueDate: '2026-12-20' }],
  }));
  assert.equal(r.message?.text, '2 categories are over their limit\n1 category is close to its limit\nA subscription price went up, see Bills\nA bill is due soon with low cash, see Outlook\n2 unusually large charges');
  assert.match(r.message!.text, /^[A-Za-z0-9 ,.\n-]+$/);
  assert.ok(!r.message!.text.includes('$') && !/\d{3,}/.test(r.message!.text));
  assert.equal(r.message!.keys.length, 7);
});

test('pruneTold drops entries older than 70 days', () => {
  assert.deepEqual(pruneTold({ a: '2026-10-05', b: '2026-10-06', c: '2026-12-15' }, '2026-12-15'), { b: '2026-10-06', c: '2026-12-15' });
});

const slice = (txnId: number, date: string, cents: number, key = 'acme market', categoryId: number | null = null): Slice => ({ txnId, accountId: 1, date, key, desc: 'x', categoryId, cents, source: null });
const earlier = (n: number, cents = -5000) => Array.from({ length: n }, (_, i) => slice(i + 1, `2026-11-${String(i + 1).padStart(2, '0')}`, cents));

test('unusualCharges: 5 earlier rows, 3x the median, at least 10000 cents, last 3 days', () => {
  const ids = new Set([4]);
  assert.deepEqual(unusualCharges([...earlier(5), slice(99, '2026-12-14', -15000)], ids, '2026-12-15'), [{ txnId: 99, amountCents: 15000, medianCents: 5000 }]);
  assert.equal(unusualCharges([...earlier(4), slice(99, '2026-12-14', -15000)], ids, '2026-12-15').length, 0);
  assert.equal(unusualCharges([...earlier(5), slice(99, '2026-12-14', -14999)], ids, '2026-12-15').length, 0);
  assert.equal(unusualCharges([...earlier(5, -2000), slice(99, '2026-12-14', -9999)], ids, '2026-12-15').length, 0); // under 10000
  assert.equal(unusualCharges([...earlier(5), slice(99, '2026-12-11', -15000)], ids, '2026-12-15').length, 0); // too old
  assert.equal(unusualCharges([...earlier(5), slice(99, '2026-12-14', -15000, 'acme market', 4)], ids, '2026-12-15').length, 1);
  assert.equal(unusualCharges([...earlier(5), slice(99, '2026-12-14', -15000, 'acme market', 9)], ids, '2026-12-15').length, 0); // income/excluded category
});
