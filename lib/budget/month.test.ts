import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monthSummary, pace, rolloverCarry, suggestLimits } from './month.ts';
import type { CategoryRow, LimitRow, Slice } from './types.ts';

const cat = (id: number, name: string, kind: CategoryRow['kind'] = 'spending', extra: Partial<CategoryRow> = {}): CategoryRow =>
  ({ id, groupName: 'Test', name, kind, sort: id, rolloverFrom: null, archived: false, aliases: [], ...extra });
let n = 0;
const sl = (date: string, categoryId: number | null, cents: number, extra: Partial<Slice> = {}): Slice =>
  ({ txnId: ++n, accountId: 1, date, key: 'acme cafe', desc: 'ACME CAFE', categoryId, cents, source: 'user', ...extra });
const lim = (categoryId: number, month: string, limitCents: number): LimitRow => ({ categoryId, month, limitCents });
const dining = cat(1, 'Dining out');
const groceries = cat(2, 'Groceries', 'spending', { rolloverFrom: '2026-10' });
const pay = cat(3, 'Pay', 'income');

test('a refund nets the category down and the headline identity holds', () => {
  const slices = [sl('2026-03-10', 1, -4000), sl('2026-04-10', 1, 4000)];
  const args = { categories: [dining], limits: [lim(1, '', 20000)], today: '2026-05-02' };
  assert.equal(monthSummary({ ...args, slices, month: '2026-03' }).categories[0].spentCents, 4000);
  const apr = monthSummary({ ...args, slices, month: '2026-04' });
  assert.equal(apr.categories[0].spentCents, -4000);
  assert.equal(apr.categories[0].leftCents, 24000);
  assert.equal(apr.categories[0].status, 'ok');
  assert.equal(apr.spendCents, -4000);
});

test('uncategorised out is spending, uncategorised in is never income', () => {
  const m = monthSummary({ slices: [sl('2026-11-02', null, -1200), sl('2026-11-03', null, 5000), sl('2026-11-04', 3, 100000)], categories: [pay], limits: [], month: '2026-11', today: '2026-12-01' });
  assert.deepEqual(m.uncategorised, { outCents: 1200, outCount: 1, inCents: 5000, inCount: 1 });
  assert.deepEqual([m.income.totalCents, m.spendCents, m.leftCents, m.unsortedCount], [100000, 1200, 98800, 2]);
  const only = monthSummary({ slices: [sl('2026-11-03', null, 20000)], categories: [pay], limits: [], month: '2026-11', today: '2026-12-01' });
  assert.equal(only.income.totalCents, 0);
});

test('rollover carries unspent money, never a debt, and only the last 12 months', () => {
  const spent: Record<string, number> = { '2026-10': 35000, '2026-11': 45000 };
  const p = (month: string, rolloverFrom = '2026-10') => rolloverCarry({ rolloverFrom, month, limitFor: () => 40000, spentFor: m => spent[m] ?? 0 });
  assert.equal(p('2026-11'), 5000);
  assert.equal(p('2026-12'), 0);
  spent['2026-11'] = 30000;
  assert.equal(p('2026-12'), 15000);
  const seen: string[] = [];
  rolloverCarry({ rolloverFrom: '2025-01', month: '2026-12', limitFor: m => { seen.push(m); return 1; }, spentFor: () => 0 });
  assert.deepEqual([seen.length, seen[0], seen[11]], [12, '2025-12', '2026-11']);
  assert.equal(rolloverCarry({ rolloverFrom: null, month: '2026-12', limitFor: () => 1, spentFor: () => 0 }), 0);
  const m = monthSummary({ slices: [sl('2026-10-05', 2, -35000), sl('2026-11-05', 2, -45000)], categories: [groceries], limits: [lim(2, '', 40000)], month: '2026-11', today: '2026-12-20' });
  assert.deepEqual([m.categories[0].carryCents, m.categories[0].availableCents, m.categories[0].leftCents], [5000, 45000, 0]);
});

test('a one-month override beats the standing limit', () => {
  const args = { slices: [], categories: [dining], limits: [lim(1, '', 20000), lim(1, '2026-12', 30000)], today: '2026-12-10' };
  assert.equal(monthSummary({ ...args, month: '2026-12' }).categories[0].limitCents, 30000);
  assert.equal(monthSummary({ ...args, month: '2026-11' }).categories[0].limitCents, 20000);
  assert.equal(monthSummary({ ...args, limits: [lim(1, '', 20000)], month: '2026-12' }).categories[0].limitCents, 20000);
});

test('a limit from a month on leaves the months before it alone, and can end', () => {
  const limits = [lim(1, '2026-03+', 20000), lim(1, '2026-05+', 30000), lim(1, '2026-06', 1000), lim(1, '2026-08+', -1)];
  const at = (month: string) => { const c = monthSummary({ slices: [sl(`${month}-10`, 1, -100)], categories: [dining], limits, month, today: '2026-09-02' }).categories[0]; return [c.limitCents, c.standingCents, c.overrideCents]; };
  assert.deepEqual(['02', '03', '04', '05', '06', '07', '08', '09'].map(m => at(`2026-${m}`)), [
    [null, null, null], [20000, 20000, null], [20000, 20000, null], [30000, 30000, null], [1000, 30000, 1000], [30000, 30000, null], [null, null, null], [null, null, null],
  ]);
});

test('pace: ok at +10% of the limit, ahead above, over past the limit', () => {
  const at = (cents: number) => monthSummary({ slices: [sl('2026-11-03', 1, -cents)], categories: [dining], limits: [lim(1, '', 30000)], month: '2026-11', today: '2026-11-15' }).categories[0];
  assert.equal(at(18000).paceCents, 15000);
  assert.equal(at(18000).status, 'ok');
  assert.equal(at(18001).status, 'ahead');
  assert.equal(at(30000).status, 'ahead');
  assert.equal(at(30001).status, 'over');
});

test('past months have no pace, future months no status, no limit means none', () => {
  const args = { slices: [sl('2026-10-03', 1, -31000)], categories: [dining], limits: [lim(1, '', 30000)] };
  const past = monthSummary({ ...args, month: '2026-10', today: '2026-11-15' });
  assert.deepEqual([past.categories[0].status, past.categories[0].paceCents, past.safePerDayCents], ['over', null, null]);
  assert.equal(monthSummary({ ...args, month: '2027-01', today: '2026-11-15' }).categories[0].status, 'none');
  assert.equal(monthSummary({ ...args, limits: [], month: '2026-10', today: '2026-11-15' }).categories[0].status, 'none');
});

test('safe per day spreads the money left over the days left, today included', () => {
  const m = monthSummary({ slices: [sl('2026-11-03', 1, -10000)], categories: [dining, cat(4, 'Fuel')], limits: [lim(1, '', 30000), lim(4, '', 1000)], month: '2026-11', today: '2026-11-21' });
  assert.equal(m.safePerDayCents, Math.floor(21000 / 10));
});

test('categories: archived hidden without activity, ordered over, ahead, ok, none', () => {
  const cats = [cat(1, 'A'), cat(2, 'B'), cat(3, 'C'), cat(4, 'D'), cat(5, 'Old', 'spending', { archived: true }), cat(6, 'Old used', 'spending', { archived: true })];
  const m = monthSummary({ slices: [sl('2026-11-03', 1, -100), sl('2026-11-03', 2, -40000), sl('2026-11-03', 3, -20000), sl('2026-11-03', 4, -5000), sl('2026-11-03', 6, -50)], categories: cats, limits: [lim(2, '', 30000), lim(3, '', 30000), lim(4, '', 30000)], month: '2026-11', today: '2026-11-15' });
  assert.deepEqual(m.categories.map(c => c.name), ['B', 'C', 'D', 'A', 'Old used']);
  assert.deepEqual(m.categories.map(c => c.status), ['over', 'ahead', 'ok', 'none', 'none']);
});

test('excluded slices are information only; auto-sorted rows are counted', () => {
  const m = monthSummary({ slices: [sl('2026-11-03', 5, -50000, { source: 'auto' }), sl('2026-11-04', 1, -300)], categories: [cat(5, 'Transfers', 'excluded'), dining], limits: [], month: '2026-11', today: '2026-11-15' });
  assert.deepEqual([m.excludedCents, m.spendCents, m.autoSortedCount], [-50000, 300, 1]);
});

test('suggest limits: median of the last three months, rounded up to $5', () => {
  const s = (m: string, c: number) => sl(`${m}-05`, 1, -c);
  const run = (slices: Slice[]) => suggestLimits({ slices, categories: [dining], today: '2026-12-10' });
  assert.deepEqual(run([s('2026-09', 30000), s('2026-10', 50000), s('2026-11', 42000), s('2026-12', 99999)]), [{ categoryId: 1, medianCents: 42000, suggestedCents: 42000, monthsUsed: 3 }]);
  assert.equal(run([s('2026-09', 41234), s('2026-10', 41234), s('2026-11', 41234)])[0].suggestedCents, 41500);
  assert.deepEqual(run([s('2026-11', 42000)]), []);
  // First data on the 3rd: that month counts. On the 12th it is a part month and is left out.
  assert.equal(run([s('2026-10', 100), s('2026-11', 200)]).length, 1);
  assert.equal(suggestLimits({ slices: [sl('2026-10-03', 1, -100), s('2026-11', 200)], categories: [dining], today: '2026-12-10' })[0].monthsUsed, 2);
  assert.deepEqual(suggestLimits({ slices: [sl('2026-11-12', 1, -100)], categories: [dining], today: '2026-12-10' }), []);
});

test('running totals end at spendCents and count only what spendCents counts', () => {
  const moved = cat(4, 'Transfers', 'excluded');
  const slices = [
    sl('2026-10-01', 1, -1000), sl('2026-10-20', 2, -3000), sl('2026-10-31', 1, -500),
    sl('2026-11-02', 1, -2000), sl('2026-11-02', null, -700), sl('2026-11-04', 1, 400), sl('2026-11-05', 3, 90000), sl('2026-11-05', 4, -80000), sl('2026-11-06', null, 5000),
    sl('2026-11-09', 2, -100), // dated after today: counted on the last day, as spendCents does
  ];
  const m = monthSummary({ slices, categories: [dining, groceries, pay, moved], limits: [], month: '2026-11', today: '2026-11-06' });
  assert.deepEqual(m.running.now, [0, 2700, 2700, 2300, 2300, 2400]);
  assert.equal(m.running.now.at(-1), m.spendCents);
  assert.equal(m.running.last!.length, 31);
  assert.equal(m.running.last!.at(-1), 4500);
  // By day 6 last month stood at 1000, and 3500 more was spent after it.
  assert.deepEqual(pace(m.running), { vsLastCents: 1400, endCents: 5900 });
});

test('no comparison without a full last month', () => {
  const run = (first: string, month = '2026-11') => monthSummary({ slices: [sl(first, 1, -1000)], categories: [dining], limits: [], month, today: '2026-11-06' }).running;
  assert.equal(run('2026-10-08').last, null);
  assert.equal(pace(run('2026-10-08')), null);
  assert.notEqual(run('2026-10-07').last, null);
  assert.deepEqual(run('2026-10-07', '2026-12').now, []); // a month that has not started
  assert.equal(pace(run('2026-10-07', '2026-12')), null);
  assert.equal(pace({ now: new Array(31).fill(500), last: new Array(28).fill(200) })!.endCents, 500); // a shorter last month
});
