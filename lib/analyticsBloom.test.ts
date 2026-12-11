import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildBloomPart, loadBloomPart, mergeBloomMonthly } from './analyticsBloom.ts';
import { withBloomMonthly, bloomInRange, type InvoiceMoney } from './bloomInvoice.ts';
import { getRange, getPriorYearRange } from './analytics.ts';

const inv = (month: string, gross: number, toDate = false): InvoiceMoney =>
  ({ month, grossCents: gross, otherIncomeCents: 500, feesCents: 200, costsCents: 300, netCents: gross + 500 - 500, toDate });
const money = [inv('2026-09', 10_000), inv('2026-10', 20_000), inv('2026-11', 5_000, true)];
const NOW = new Date(2026, 10, 15, 12);
const blank = (month: string) => ({ month, revenue: 0, profit: 0 });
const resell = [{ month: '2026-08', revenue: 90, profit: 12.34 }, { month: '2026-10', revenue: 400, profit: 100.5 }, { month: '2026-11', revenue: 30, profit: -4.1 }];

test('the combined monthly rows equal withBloomMonthly for the same inputs', () => {
  const part = buildBloomPart(money, { state: 'ok', asOf: null }, NOW);
  const merged = mergeBloomMonthly(resell, part.months, blank);
  assert.deepEqual(merged, withBloomMonthly(resell, money, blank));
});

test('per-period Bloom figures equal bloomInRange over the same ranges', () => {
  const part = buildBloomPart(money, { state: 'ok', asOf: null }, NOW);
  const r = getRange('current_quarter', NOW);
  assert.deepEqual(part.periods.find(p => p.period === 'current_quarter')!.bloom.current, bloomInRange(money, r.start, r.end));
  assert.equal(part.periods.length, 6);
  assert.equal(part.bloomInvoiceCount, 3);
});

test('with no invoices every month merges as zero Bloom', () => {
  const part = buildBloomPart([], { state: 'off', asOf: null }, NOW);
  assert.deepEqual(mergeBloomMonthly(resell, part.months, blank), withBloomMonthly(resell, [], blank));
});

test('the Bloom part is built from the injected reader and carries its status', async () => {
  let calls = 0;
  const status = { state: 'stale' as const, asOf: '2026-11-10T00:00:00.000Z' };
  const part = await loadBloomPart(async () => { calls++; return { money, status }; }, NOW);
  assert.equal(calls, 1);
  assert.deepEqual(part.bloomStatus, status);
});

test('/api/analytics never touches the ledger', () => {
  const src = readFileSync(new URL('../app/api/analytics/route.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /loadInvoiceMoneyWithStatus|loadInvoiceMoneyToDate|fetchMonthToDate|bloomRead/);
  const bloom = readFileSync(new URL('../app/api/analytics/bloom/route.ts', import.meta.url), 'utf8');
  assert.match(bloom, /loadInvoiceMoneyWithStatus/);
});

test('the prior-year comparison covers the prior-year range, not the current one', () => {
  const m = [inv('2025-02', 10_000), inv('2026-02', 20_000)];
  const now = new Date(2026, 2, 15, 12);
  const p = buildBloomPart(m, { state: 'ok', asOf: null }, now).periods.find(x => x.period === 'last_month')!.bloom;
  assert.equal(p.current.grossCents, 20_000);
  assert.equal(p.comparison.grossCents, 10_000);
  const prior = getPriorYearRange('last_month', now);
  assert.deepEqual(p.comparison, bloomInRange(m, prior.start, prior.end));
});

test('the period ranges come from the injected now, not the wall clock', () => {
  // A fixed date far from today: only the injected clock can put the 2021 invoice inside "last month".
  const m = [inv('2021-02', 7_000)];
  const part = buildBloomPart(m, { state: 'ok', asOf: null }, new Date(2021, 2, 10, 12));
  assert.equal(part.periods.find(x => x.period === 'last_month')!.bloom.current.grossCents, 7_000);
  const later = buildBloomPart(m, { state: 'ok', asOf: null }, new Date(2021, 4, 10, 12));
  assert.equal(later.periods.find(x => x.period === 'last_month')!.bloom.current.grossCents, 0);
});

test('a failed Bloom request never yields dollar figures; an empty but ok response does', async () => {
  const { bloomDisplay } = await import('./analyticsBloom.ts');
  const failed = bloomDisplay(null, true, 'current_month');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.figures, null);
  assert.ok(!JSON.stringify(failed).includes('$0.00'));
  assert.equal(bloomDisplay(null, false, 'current_month').state, 'loading');
  assert.equal(bloomDisplay(null, false, 'current_month').figures, null);
  const empty = bloomDisplay(buildBloomPart([], { state: 'ok', asOf: null }, NOW), false, 'current_month');
  assert.equal(empty.state, 'empty');
  assert.deepEqual(empty.figures, { revenue: '$0.00', cost: '$0.00', net: '$0.00' });
  const loaded = bloomDisplay(buildBloomPart(money, { state: 'ok', asOf: null }, NOW), false, 'current_quarter');
  assert.equal(loaded.state, 'loaded');
  assert.ok(loaded.figures);
  // an answer already held is kept when a later retry fails (the page counts the request as failed only with nothing to show)
  assert.equal(bloomDisplay(buildBloomPart(money, { state: 'ok', asOf: null }, NOW), true, 'current_quarter').state, 'loaded');
});
