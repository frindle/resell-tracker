import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildBloomPart, loadBloomPart, mergeBloomMonthly } from './analyticsBloom.ts';
import { withBloomMonthly, bloomInRange, type InvoiceMoney } from './bloomInvoice.ts';
import { getRange } from './analytics.ts';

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
