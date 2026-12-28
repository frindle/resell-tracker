// forecast.ts, on made-up numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildForecast, dailyVariable } from './forecast.ts';
import type { Bill } from './types.ts';

const bill = (key: string, amountCents: number, nextDate: string, extra: Partial<Bill> = {}): Bill => ({
  key, storeKey: key, dir: amountCents < 0 ? 'out' : 'in', cadence: 'monthly', amountCents, variable: false, lastDate: nextDate, nextDate, count: 3, priceChange: null,
  state: 'active', status: 'confirmed', label: key, categoryId: null, ...extra,
});
const input = { today: '2026-12-27', days: 30 as const, startCents: 100000, cardsOwedCents: 0, includeCards: false, dailyVariableCents: 1000, includeVariable: true,
  bills: [bill('rent', -50000, '2026-12-30'), bill('pay', 80000, '2027-01-02')] };
const at = (r: ReturnType<typeof buildForecast>, d: string) => r.days.find(x => x.date === d)?.balanceCents;

test('the daily line, its lowest day, and the bills behind it', () => {
  const r = buildForecast(input);
  assert.deepEqual(['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'].map(d => at(r, d)), [99000, 98000, 47000, 46000, 45000, 124000]);
  assert.deepEqual(r.lowest, { date: '2027-01-01', cents: 45000 });
  assert.equal(r.firstBelowZero, null);
  assert.equal(r.days.length, 30);
  assert.deepEqual(r.billsDue.map(b => [b.date, b.key]), [['2026-12-30', 'rent'], ['2027-01-02', 'pay']]);
});

test('card debt lands on day 1 and can push the line below zero', () => {
  const r = buildForecast({ ...input, cardsOwedCents: 90000, includeCards: true });
  assert.deepEqual(['2026-12-28', '2026-12-29', '2026-12-30'].map(d => at(r, d)), [9000, 8000, -43000]);
  assert.equal(r.firstBelowZero, '2026-12-30');
});

test('suggested inflows and missed bills are not counted; a suggested outflow is', () => {
  const r = buildForecast({ ...input, dailyVariableCents: 0, bills: [bill('pay', 80000, '2026-12-30', { status: 'suggested' }), bill('gym', -3000, '2026-12-30', { status: 'suggested' }), bill('old', -9000, '2026-12-30', { state: 'missed' })] });
  assert.equal(at(r, '2026-12-30'), 97000);
});

test('the lowest day on a tie is the earliest', () => {
  const r = buildForecast({ ...input, bills: [], dailyVariableCents: 0 });
  assert.deepEqual(r.lowest, { date: '2026-12-28', cents: 100000 });
});

test('dailyVariable: average of unbilled spending, nothing for a short history', () => {
  const row = (date: string, cents: number, key = 'acme cafe', categoryKind: 'spending' | 'excluded' | null = 'spending') => ({ date, key, cents, categoryKind });
  const rows = [row('2026-10-01', -9000), row('2026-11-01', -9000, 'streamo'), row('2026-11-05', -5000, 'acme cafe', 'excluded'), row('2026-12-01', 20000, 'pay', null)];
  // 88 days from the first row; only the first row is unbilled, spending and money out
  const r = dailyVariable({ rows, billKeys: new Set(['streamo|out']), manualOutDollars: new Set(), today: '2026-12-27' });
  assert.deepEqual(r, { dailyCents: Math.round(9000 / 88), note: null });
  const short = dailyVariable({ rows: [row('2026-12-10', -9000)], billKeys: new Set(), manualOutDollars: new Set(), today: '2026-12-27' });
  assert.deepEqual(short, { dailyCents: 0, note: 'Not enough history for day-to-day spending yet' });
  assert.equal(dailyVariable({ rows: [], billKeys: new Set(), manualOutDollars: new Set(), today: '2026-12-27' }).dailyCents, 0);
});

test('dailyVariable: a broad-key bill is matched by its dollar amount', () => {
  const rows = [{ date: '2026-10-01', key: 'amazon', cents: -1499, categoryKind: null }, { date: '2026-10-02', key: 'amazon', cents: -2300, categoryKind: null }];
  assert.equal(dailyVariable({ rows, billKeys: new Set(['amazon|15|out']), manualOutDollars: new Set(), today: '2026-12-27' }).dailyCents, Math.round(2300 / 88));
});

test('dailyVariable: past charges equal to a manual bill are left out so the bill is not counted twice', () => {
  const rows = [{ date: '2026-10-01', key: 'acme gym', cents: -4000, categoryKind: 'spending' as const }, { date: '2026-10-02', key: 'acme cafe', cents: -2300, categoryKind: 'spending' as const }];
  assert.equal(dailyVariable({ rows, billKeys: new Set(), manualOutDollars: new Set([40]), today: '2026-12-27' }).dailyCents, Math.round(2300 / 88));
});

test('a suggested card payment is not counted again when card debt is taken on day 1', () => {
  const pay = bill('ach payment acme card', -5000, '2026-12-30', { status: 'suggested' });
  const on = buildForecast({ ...input, bills: [pay], cardsOwedCents: 5000, includeCards: true, includeVariable: false });
  assert.equal(on.billsDue.length, 0);
  assert.equal(at(on, '2026-12-30'), 95000);
  assert.equal(buildForecast({ ...input, bills: [pay], includeVariable: false }).billsDue.length, 1);
});
