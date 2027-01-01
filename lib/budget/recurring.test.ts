// recurring.ts, on made-up rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addCadence, billKey, billsByDay, detectRecurring, amountOn, chargesByBill, mergeBills, occurrences, oneRowPerTxn, realDay } from './recurring.ts';
import type { Bill, BillDecision, CatKind } from './types.ts';

let id = 0;
const rows = (key: string, cents: number[], dates: string[]) => dates.map((date, i) => ({ txnId: ++id, date, key, cents: cents[i] ?? cents[0], categoryKind: null as CatKind | null }));
const D3 = ['2026-09-05', '2026-10-05', '2026-11-05'];

test('a monthly series: next date, then missed after the grace and active before it', () => {
  const r = rows('streamo', [-1599], D3);
  const [s] = detectRecurring({ rows: r, today: '2026-12-07' });
  assert.deepEqual([s.key, s.cadence, s.amountCents, s.nextDate, s.state], ['streamo|out', 'monthly', -1599, '2026-12-05', 'active']);
  assert.equal(detectRecurring({ rows: r, today: '2026-12-10' })[0].state, 'missed');
});

test('a price change is flagged and becomes the amount', () => {
  const [s] = detectRecurring({ rows: rows('streamo', [-1599, -1599, -1599, -1799], [...D3, '2026-12-05']), today: '2026-12-06' });
  assert.deepEqual(s.priceChange, { fromCents: -1599, toCents: -1799 });
  assert.equal(s.amountCents, -1799);
  assert.equal(s.variable, false);
});

test('a variable bill uses the median of the last three and has no price change', () => {
  const [s] = detectRecurring({ rows: rows('city utility', [-6000, -7500, -5200, -8100], ['2026-09-10', '2026-10-10', '2026-11-10', '2026-12-10']), today: '2026-12-11' });
  assert.equal(s.variable, true);
  assert.equal(s.priceChange, null);
  assert.equal(s.amountCents, -7500);
});

test('not a series: two rows, uneven gaps, wild amounts, a quarterly pattern, an excluded category, a stopped series', () => {
  const none = (r: ReturnType<typeof rows>, today = '2026-12-01') => assert.deepEqual(detectRecurring({ rows: r, today }), []);
  none(rows('a', [-500], ['2026-10-05', '2026-11-05']));
  none(rows('a', [-500], ['2026-09-01', '2026-09-11', '2026-10-31', '2026-11-20']));
  none(rows('a', [-500, -5000, -500], D3));
  none(rows('a', [-500], ['2026-03-05', '2026-06-03', '2026-09-01']), '2026-12-01');
  none(rows('a', [-500], D3).map(x => ({ ...x, categoryKind: 'excluded' as CatKind | null })));
  none(rows('a', [-500], D3), '2027-03-01');
});

test('weekly and biweekly pay are found; a deposit is an inflow', () => {
  const weekly = detectRecurring({ rows: rows('gym', [-1000], ['2026-11-05', '2026-11-12', '2026-11-19', '2026-11-26']), today: '2026-11-27' });
  assert.deepEqual([weekly[0].cadence, weekly[0].nextDate], ['weekly', '2026-12-03']);
  const pay = detectRecurring({ rows: rows('acme pay', [250000], ['2026-11-06', '2026-11-20', '2026-12-04']), today: '2026-12-05' });
  assert.deepEqual([pay[0].dir, pay[0].cadence, pay[0].nextDate, pay[0].amountCents], ['in', 'biweekly', '2026-12-18', 250000]);
});

test('pay on the 1st and 15th, with weekend shifts, is semimonthly; 14-day pay stays biweekly', () => {
  const semi = detectRecurring({ rows: rows('acme pay', [250000], ['2026-09-01', '2026-09-15', '2026-10-01', '2026-10-15', '2026-11-02', '2026-11-15']), today: '2026-11-20' });
  assert.deepEqual([semi[0].cadence, semi[0].nextDate, semi[0].state], ['semimonthly', '2026-12-01', 'active']);
  const two = detectRecurring({ rows: rows('acme pay', [250000], ['2026-11-06', '2026-11-20', '2026-12-04', '2026-12-17', '2027-01-01']), today: '2027-01-02' });
  assert.equal(two[0].cadence, 'biweekly');
});

test('oneRowPerTxn: parts of one transaction become one row, excluded only if every part is', () => {
  const part = (txnId: number, cents: number, categoryKind: CatKind | null) => ({ txnId, date: '2026-11-05', key: 'k', cents, categoryKind });
  assert.deepEqual(oneRowPerTxn([part(1, -600, 'excluded'), part(1, -400, 'spending'), part(2, -300, 'excluded'), part(2, -200, 'excluded'), part(3, -50, null)]), [part(1, -1000, 'spending'), part(2, -500, 'excluded'), part(3, -50, null)]);
});

test('a broad retailer key is detected per dollar amount', () => {
  const noise = [2300, 870, 4100, 1260, 5500, 330, 7200, 990, 2750, 6100, 480, 3900];
  const days = ['2026-09-02', '2026-09-09', '2026-09-20', '2026-09-21', '2026-10-01', '2026-10-12', '2026-10-13', '2026-10-25', '2026-11-02', '2026-11-03', '2026-11-17', '2026-11-28'];
  const found = detectRecurring({ rows: [...rows('amazon', [-1499], D3), ...rows('amazon', noise.map(n => -n), days)], today: '2026-11-29' });
  assert.deepEqual(found.map(s => [s.key, s.storeKey, s.cadence, s.amountCents]), [['amazon|15|out', 'amazon', 'monthly', -1499]]);
});

const base = detectRecurring({ rows: rows('streamo', [-1599], D3), today: '2026-12-07' });
const dec = (d: Partial<BillDecision> & Pick<BillDecision, 'key' | 'status'>): BillDecision => ({ label: null, amountCents: null, cadence: null, nextDate: null, categoryId: null, ...d });

test('mergeBills: dismissed hides and counts, confirmed overrides, manual rolls forward', () => {
  assert.deepEqual(mergeBills(base, [dec({ key: 'streamo|out', status: 'dismissed' })], '2026-12-07'), { bills: [], dismissedCount: 1 });
  const [c] = mergeBills(base, [dec({ key: 'streamo|out', status: 'confirmed', label: 'Streaming', amountCents: -1799 })], '2026-12-07').bills;
  assert.deepEqual([c.status, c.label, c.amountCents], ['confirmed', 'Streaming', -1799]);
  assert.equal(mergeBills(base, [], '2026-12-07').bills[0].status, 'suggested');
  const m = mergeBills([], [dec({ key: 'm:0a1b2c3d', status: 'manual', label: 'Rent', amountCents: -90000, cadence: 'monthly', nextDate: '2026-10-31' })], '2026-12-07').bills[0];
  assert.deepEqual([m.nextDate, m.state, m.count, m.lastDate], ['2026-12-31', 'active', 0, '2026-12-31']);
});

test('occurrences: step by cadence, due-now bills land tomorrow, missed bills are skipped', () => {
  const [s] = base;
  const b: Bill = { ...s, status: 'confirmed', label: 'x', categoryId: null };
  assert.deepEqual(occurrences(b, '2026-12-07', '2027-02-10'), ['2026-12-08', '2027-01-05', '2027-02-05']);
  assert.deepEqual(occurrences({ ...b, nextDate: '2026-12-20' }, '2026-12-07', '2027-01-10'), ['2026-12-20']);
  assert.deepEqual(occurrences({ ...b, state: 'missed' }, '2026-12-07', '2027-02-10'), []);
});

test('billsByDay: paid and coming dates land in their own month, and a bill due earlier never moves into a later month', () => {
  const [s] = base;
  const b: Bill = { ...s, status: 'confirmed', label: 'x', categoryId: null, lastDate: '2026-12-05', nextDate: '2027-01-05', count: 3 };
  const days = (m: string, x = b) => [...billsByDay([x], m, '2026-12-20')].map(([d, l]) => [d, l[0].paid]);
  assert.deepEqual(days('2026-12'), [['2026-12-05', true]]);
  assert.deepEqual(days('2027-01'), [['2027-01-05', false]]);
  assert.deepEqual(days('2027-02'), [['2027-02-05', false]]);
  // Late but still active: due today, not on the 1st of a later month.
  assert.deepEqual(days('2026-12', { ...b, nextDate: '2026-12-19' }), [['2026-12-05', true], ['2026-12-20', false]]);
  assert.deepEqual(days('2027-01', { ...b, nextDate: '2026-12-19' }), [['2027-01-19', false]]);
  assert.deepEqual(days('2026-12', { ...b, count: 0, lastDate: '2026-12-22', nextDate: '2026-12-22' }), [['2026-12-22', false]]);
});

test('addCadence clamps month ends without drifting', () => {
  assert.equal(addCadence('2026-01-31', 'monthly'), '2026-02-28');
  assert.equal(addCadence('2026-01-31', 'monthly', 2), '2026-03-31');
  assert.equal(addCadence('2026-01-31', 'yearly'), '2027-01-31');
  assert.equal(addCadence('2026-12-01', 'biweekly'), '2026-12-15');
});

test('addCadence semimonthly: 1st and 15th, across a year end and February', () => {
  const next = (d: string, n = 1) => addCadence(d, 'semimonthly', n);
  assert.deepEqual([next('2026-12-01'), next('2026-12-15'), next('2026-12-31'), next('2026-12-01', 2)], ['2026-12-15', '2027-01-01', '2027-01-15', '2027-01-01']);
  assert.deepEqual([next('2027-02-01'), next('2027-02-15'), next('2027-02-28'), next('2026-01-31')], ['2027-02-15', '2027-03-01', '2027-03-15', '2026-02-15']);
  assert.deepEqual([next('2026-11-13'), next('2026-10-30'), next('2026-11-05'), next('2026-11-20')], ['2026-12-01', '2026-11-15', '2026-11-20', '2026-12-05']); // weekend shifts; 5th and 20th
});

test('mergeBills: a stored decision with an impossible date is skipped, not thrown on', () => {
  const bad = dec({ key: 'streamo|out', status: 'confirmed', nextDate: '2026-99-99', cadence: 'weekly' });
  assert.equal(mergeBills(base, [bad], '2026-12-07').bills[0].state, base[0].state);
  assert.deepEqual(mergeBills([], [dec({ key: 'm:0a1b2c3d', status: 'manual', amountCents: -100, cadence: 'weekly', nextDate: '0001-01-01' })], '2026-12-07').bills, []);
  assert.equal(realDay('2026-02-30'), false);
  assert.equal(realDay('2026-12-07'), true);
});

test('a bill marked on one charge shows before it is detected, gives way to the detected series, and drops once charges stop', () => {
  const one = rows('gymco', [-4500], ['2026-12-10']);
  const key = billKey('gymco', -4500);
  const d = [dec({ key, status: 'confirmed', label: 'Gym', cadence: 'monthly', nextDate: '2027-01-10' })];
  const at = (r: typeof one, today: string) => mergeBills(detectRecurring({ rows: r, today }), d, today, chargesByBill(r)).bills;
  const [b] = at(one, '2026-12-31');
  assert.deepEqual([b.status, b.amountCents, b.nextDate, b.lastDate, b.count, b.cadence, b.months], ['confirmed', -4500, '2027-01-10', '2026-12-10', 1, 'monthly', undefined]);
  assert.equal(at(one, '2027-02-10').length, 1);
  assert.equal(at(one, '2027-02-11').length, 0);
  // charged two days early: January is paid, so February is next
  assert.equal(at(rows('gymco', [-4500], ['2026-12-10', '2027-01-08']), '2027-01-09')[0].nextDate, '2027-02-10');
  const three = rows('gymco', [-4500], ['2026-12-10', '2027-01-10', '2027-02-10']);
  assert.deepEqual(at(three, '2027-02-12').map(x => [x.key, x.status, x.count]), [[key, 'confirmed', 3]]);
  assert.equal(at(one.map(r => ({ ...r, categoryKind: 'excluded' as const })), '2026-12-31').length, 0);
});

test('a bill that changes with the season costs what the same month cost a year before, then what was typed, then the usual', () => {
  // power: high in summer, so too uneven to be detected by itself
  const year = [90, 85, 80, 95, 150, 260, 310, 300, 240, 130, 90, 95].map(x => -x * 100);
  const dates = year.map((_, i) => `2026-${String(i + 1).padStart(2, '0')}-${i % 2 ? '03' : '01'}`);
  const key = billKey('powerco', -1);
  const mark = (more: Partial<BillDecision> = {}) => [dec({ key, status: 'confirmed', label: 'Power', cadence: 'monthly', nextDate: '2027-01-02', ...more })];
  const today = '2026-12-31';
  const at = (r: ReturnType<typeof rows>, d: BillDecision[]) => mergeBills(detectRecurring({ rows: r, today }), d, today, chargesByBill(r)).bills[0];
  const full = rows('powerco', year, dates);
  const b = at(full, mark());
  assert.deepEqual(b.months, year);
  assert.deepEqual([b.amountCents, amountOn(b, '2027-07-02'), b.paidCents], [-9000, -31000, -9500]);
  assert.deepEqual(billsByDay([b], '2027-06', today).get('2027-06-02')?.[0].bill.amountCents, -26000);
  // four months known: July is the typed amount, March the usual one
  const recent = full.slice(8), typed: (number | null)[] = Array(12).fill(null); typed[6] = 29900; typed[9] = 1;
  const c = at(recent, mark({ months: typed }));
  assert.deepEqual([c.months![6], c.months![2], c.months![9]], [-29900, -9500, -13000]);
  // an amount typed for the whole bill stands, and a steady bill ignores last year
  assert.equal(at(full, mark({ amountCents: -20000 })).months, undefined);
  const steady = rows('streamo', [-1000, ...Array(12).fill(-1050)], ['2025-12-05', ...year.map((_, i) => `2026-${String(i + 1).padStart(2, '0')}-05`)]);
  assert.equal(mergeBills(detectRecurring({ rows: steady, today }), [], today, chargesByBill(steady)).bills[0].months, undefined);
});
