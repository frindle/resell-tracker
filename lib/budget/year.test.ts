import { test } from 'node:test';
import assert from 'node:assert/strict';
import { yearPlan } from './year.ts';
import type { Bill, CategoryRow, LimitRow, Slice } from './types.ts';

// All data is made up.
const cat = (id: number, name: string, kind: CategoryRow['kind'] = 'spending', extra: Partial<CategoryRow> = {}): CategoryRow =>
  ({ id, groupName: 'Test', name, kind, sort: id, rolloverFrom: null, archived: false, aliases: [], ...extra });
let n = 0;
const sl = (date: string, categoryId: number | null, cents: number, extra: Partial<Slice> = {}): Slice =>
  ({ txnId: ++n, accountId: 1, date, key: 'acme cafe', desc: 'ACME CAFE', categoryId, cents, source: 'user', ...extra });
const lim = (categoryId: number, month: string, limitCents: number): LimitRow => ({ categoryId, month, limitCents });
const bill = (key: string, amountCents: number, nextDate: string, extra: Partial<Bill> = {}): Bill => ({
  key, storeKey: key, dir: amountCents < 0 ? 'out' : 'in', cadence: 'monthly', amountCents, variable: false, lastDate: '2026-12-01', nextDate, count: 3,
  priceChange: null, state: 'active', status: 'confirmed', label: key, categoryId: null, ...extra,
});
const today = '2026-12-28';
const dining = cat(1, 'Dining out'), car = cat(2, 'Car insurance'), pay = cat(3, 'Pay', 'income'), moves = cat(4, 'Transfers', 'excluded');
const categories = [dining, car, pay, moves];
// Usual month for dining: the middle one of 100, 200 and 300 dollars.
const past = [sl('2026-09-01', 1, -10000), sl('2026-10-05', 1, -20000), sl('2026-11-05', 1, -30000), sl('2026-12-05', 1, -5000)];
const base = { slices: past, categories, limits: [] as LimitRow[], bills: [] as Bill[], year: 2026, today };
const plan = (extra: Partial<typeof base>) => yearPlan({ ...base, ...extra });
const cells = (p: ReturnType<typeof yearPlan>, id: number | null) => p.rows.find(r => r.categoryId === id)!.cells.map(c => c?.cents ?? null);

test('real money for the past, blanks before the first charge, usual spending ahead', () => {
  const p = plan({});
  assert.deepEqual(cells(p, 1), [null, null, null, null, null, null, null, null, 10000, 20000, 30000, 20000]);
  assert.deepEqual(p.spendByMonth, cells(p, 1));
  assert.deepEqual([p.firstYear, p.currentMonth, p.months[0], p.months[11]], [2026, '2026-12', '2026-01', '2026-12']);
  assert.deepEqual(cells(plan({ year: 2027 }), 1), Array(12).fill(20000));
  assert.equal(plan({ year: 2027 }).rows.find(r => r.categoryId === 1)!.totalCents, 240000);
});

test('a limit replaces usual spending, one month can differ, and overspending counts in full', () => {
  const next = plan({ year: 2027, limits: [lim(1, '', 25000), lim(1, '2027-05', 40000)] });
  assert.deepEqual(cells(next, 1), [25000, 25000, 25000, 25000, 40000, 25000, 25000, 25000, 25000, 25000, 25000, 25000]);
  assert.deepEqual(next.rows[0].cells[4], { cents: 40000, billCents: 0, limitCents: 40000, overrideCents: 40000 });
  const now = plan({ limits: [lim(1, '', 1000)] });
  assert.equal(cells(now, 1)[11], 5000);                       // already past the limit this month
  assert.equal(now.rows[0].cells[10]!.limitCents, null);       // a finished month has nothing left to set
  assert.equal(cells(plan({ limits: [lim(1, '', 0)], year: 2027 }), 1)[0], 0); // a limit of zero is a limit
});

test('a yearly bill lands in its month, once, and a rollover limit already saved for it', () => {
  const yearly = [bill('insurer', -120000, '2027-05-10', { cadence: 'yearly', categoryId: 2 })];
  const flat = (v: number, may: number) => Array.from({ length: 12 }, (_, m) => (m === 4 ? may : v));
  assert.deepEqual(cells(plan({ year: 2027, bills: yearly }), 2), flat(0, 120000));
  assert.deepEqual(cells(plan({ year: 2027, bills: yearly, limits: [lim(2, '', 10000)] }), 2), flat(10000, 120000));
  const saving = [dining, { ...car, rolloverFrom: '2026-10' }, pay, moves];
  assert.deepEqual(cells(plan({ year: 2027, bills: yearly, limits: [lim(2, '', 10000)], categories: saving }), 2), flat(10000, 10000));
  // On top of usual spending, because the usual month never contained it.
  assert.deepEqual(cells(plan({ year: 2027, bills: [{ ...yearly[0], categoryId: 1 }] }), 1), flat(20000, 140000));
});

test('a monthly bill is part of the usual month, not added to it', () => {
  assert.deepEqual(cells(plan({ year: 2027, bills: [bill('club', -5000, '2027-01-03', { categoryId: 1 })] }), 1), Array(12).fill(20000));
  assert.deepEqual(cells(plan({ year: 2027, bills: [bill('club', -50000, '2027-01-03', { categoryId: 1 })] }), 1), Array(12).fill(50000));
});

test('a bill with no category follows its own charges; guesses that stopped and bills between own accounts do not count', () => {
  const slices = [...past, sl('2026-12-02', 2, -7000, { key: 'insurer' })];
  assert.equal(cells(plan({ year: 2027, slices, bills: [bill('insurer', -7000, '2027-01-02')] }), 2)[0], 7000);
  const loose = plan({ year: 2027, bills: [bill('mystery', -900, '2027-01-02')] });
  assert.equal(cells(loose, null)[0], 900);
  assert.equal(loose.rows.at(-1)!.name, 'No category yet');
  const skipped = [bill('old', -900, '2027-01-02', { status: 'suggested', state: 'stopped' }), bill('card', -900, '2027-01-02', { categoryId: 4 })];
  assert.equal(plan({ year: 2027, bills: skipped }).rows.some(r => r.categoryId === null), false);
});

test('income ahead: confirmed pay first, else the usual month, else unknown', () => {
  const paid = [...past, sl('2026-09-02', 3, 300000), sl('2026-10-02', 3, 300000), sl('2026-11-02', 3, 340000)];
  assert.deepEqual([plan({ year: 2027 }).incomeFrom, plan({ year: 2027 }).incomeByMonth[0]], [null, 0]);
  const usual = plan({ slices: paid });
  assert.deepEqual([usual.incomeFrom, ...usual.incomeByMonth.slice(8)], ['usual', 300000, 300000, 340000, 300000]);
  const salary = bill('employer', 350000, '2027-01-15', { categoryId: 3 });
  const known = plan({ year: 2027, slices: paid, bills: [salary] });
  assert.deepEqual([known.incomeFrom, ...known.incomeByMonth], ['bills', ...Array(12).fill(350000)]);
  assert.equal(plan({ year: 2027, slices: paid, bills: [{ ...salary, status: 'suggested' }] }).incomeFrom, 'usual');
});

test('no-category money out is spending, no-category money in is not income, own transfers are neither', () => {
  const p = plan({ slices: [...past, sl('2026-11-20', null, -700), sl('2026-11-21', null, 9900), sl('2026-11-22', 4, -50000)] });
  assert.equal(p.spendByMonth[10], 30700);
  assert.equal(p.incomeByMonth[10], 0);
  assert.equal(p.rows.some(r => r.categoryId === 4 || r.categoryId === 3), false);
});

test('an archived category keeps its history and gets nothing ahead', () => {
  const old = { ...car, archived: true };
  const slices = [...past, sl('2026-11-20', 2, -700)];
  const args = { slices, categories: [dining, old, pay, moves], limits: [lim(2, '', 5000)] };
  assert.deepEqual(cells(plan(args), 2).slice(9), [0, 700, 0]);
  assert.equal(plan({ ...args, year: 2027 }).rows.some(r => r.categoryId === 2), false);
});

test('a budget with no charges yet still gives twelve months', () => {
  const p = plan({ slices: [] });
  assert.deepEqual([p.months.length, p.spendByMonth[11], p.spendByMonth[0], p.incomeFrom], [12, 0, null, null]);
});

test('a frequent bill is part of usual spending, a quarterly one comes on top', () => {
  const every2 = bill('gym', -12000, '2027-01-08', { cadence: 'biweekly', categoryId: 1 }), quarter = bill('club', -5000, '2027-02-10', { cadence: 'quarterly', categoryId: 1 });
  // Three payments in April and October. Two are more than the usual 200 dollars.
  assert.deepEqual(cells(plan({ year: 2027, bills: [every2] }), 1), [24000, 24000, 24000, 36000, 24000, 24000, 24000, 24000, 24000, 36000, 24000, 24000]);
  assert.deepEqual(cells(plan({ year: 2027, bills: [{ ...every2, amountCents: -1000 }, quarter] }), 1), [20000, 25000, 20000, 20000, 25000, 20000, 20000, 25000, 20000, 20000, 25000, 20000]);
});
