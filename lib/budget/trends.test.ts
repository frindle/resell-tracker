import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trends } from './trends.ts';
import type { CategoryRow, Slice } from './types.ts';

const cat = (id: number, name: string, kind: CategoryRow['kind'] = 'spending'): CategoryRow => ({ id, groupName: 'Test', name, kind, sort: id, rolloverFrom: null, archived: false, aliases: [] });
let n = 0;
const sl = (date: string, categoryId: number | null, cents: number): Slice => ({ txnId: ++n, accountId: 1, date, key: 'k', desc: 'd', categoryId, cents, source: 'user' });
const cats = [cat(1, 'Dining out'), cat(2, 'Groceries'), cat(3, 'Pay', 'income')];

test('window starts at the first data month and ends at this month', () => {
  const t = trends({ slices: [sl('2026-10-05', 1, -1000), sl('2026-11-05', 1, -2000), sl('2026-12-05', 3, 90000)], categories: cats, today: '2026-12-10' });
  assert.deepEqual(t.months, ['2026-10', '2026-11', '2026-12']);
  assert.equal(t.monthsOfData, 3);
  assert.deepEqual(t.series.map(s => [s.name, s.byMonth]), [['Dining out', [1000, 2000, 0]]]);
  assert.deepEqual([t.totalByMonth, t.incomeByMonth], [[1000, 2000, 0], [0, 0, 90000]]);
  assert.deepEqual(trends({ slices: [sl('2026-10-05', 1, -1000)], categories: cats, today: '2026-12-10', months: 2 }).months, ['2026-11', '2026-12']);
});

test('no data: empty window, no changes', () => {
  assert.deepEqual(trends({ slices: [], categories: cats, today: '2026-12-10' }), { months: [], monthsOfData: 0, series: [], totalByMonth: [], incomeByMonth: [], changes: [] });
});

test('uncategorised out counts in the total, uncategorised in does not', () => {
  const t = trends({ slices: [sl('2026-12-01', null, -700), sl('2026-12-02', null, 900)], categories: cats, today: '2026-12-10' });
  assert.deepEqual([t.totalByMonth, t.incomeByMonth, t.series], [[700], [0], []]);
});

test('changes: last completed month against the mean of up to three before it', () => {
  const rows = [
    sl('2026-08-05', 1, -10000), sl('2026-09-05', 1, -10000), sl('2026-10-05', 1, -10000), sl('2026-11-05', 1, -16000), // +60%
    sl('2026-08-05', 2, -10000), sl('2026-09-05', 2, -10000), sl('2026-10-05', 2, -10000), sl('2026-11-05', 2, -11000), // +10%: too small
  ];
  const t = trends({ slices: rows, categories: cats, today: '2026-12-10' });
  assert.deepEqual(t.changes, [{ categoryId: 1, name: 'Dining out', lastMonthCents: 16000, avgPriorCents: 10000, deltaCents: 6000, pct: 60 }]);
});

test('changes: a new category has no percent; one prior month is not enough', () => {
  const t = trends({ slices: [sl('2026-10-05', 2, -100), sl('2026-11-05', 1, -5000)], categories: cats, today: '2026-12-10' });
  assert.deepEqual(t.changes.map(c => [c.name, c.pct]), [['Dining out', null]]);
  assert.deepEqual(trends({ slices: [sl('2026-11-05', 1, -5000)], categories: cats, today: '2026-12-10' }).changes, []);
});
