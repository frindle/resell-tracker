import test from 'node:test';
import assert from 'node:assert/strict';
import { owedByGroup, owedAmount, OWED_COLUMNS, type OwedOrder } from './owedByGroup.ts';

const order = (o: Partial<OwedOrder> = {}): OwedOrder => ({
  lost: false, cancelled: false, salePriceSynced: false, salePrice: 100, bgPaidAmount: null, bgExpectedPayout: null, bgCredited: false,
  bgShortPaid: null, bfmrStatus: null, overdueAt: null, buyer: { name: 'Group A' }, returns: [], commitmentLinks: [], bfmrLinks: [], delivery: null, ...o,
});

test('each pending and open status lands in its column', () => {
  const r = owedByGroup([
    order({ delivery: { deliveredOk: true, receivedOk: true } }),
    order({ delivery: { deliveredOk: true, receivedOk: false }, salePrice: 50 }),
    order({ delivery: null, salePrice: 25 }),
    order({ delivery: { deliveredOk: false, receivedOk: false }, salePrice: 10 }),
    order({ overdueAt: '2020-01-01', salePrice: 200 }),
    order({ bgPaidAmount: 30, bgExpectedPayout: 80 }),
  ]);
  assert.equal(r.rows.length, 1);
  const row = r.rows[0];
  assert.deepEqual(row.received, { count: 1, amount: 100, noAmount: 0 });
  assert.deepEqual(row.delivered, { count: 1, amount: 50, noAmount: 0 });
  assert.deepEqual(row.transit, { count: 2, amount: 35, noAmount: 0 });
  assert.deepEqual(row.overdue, { count: 1, amount: 200, noAmount: 0 });
  assert.deepEqual(row.partial, { count: 1, amount: 50, noAmount: 0 });
  assert.deepEqual(row.total, { count: 6, amount: 435, noAmount: 0 });
});

test('cancelled, lost, paid, returned and none orders are left out', () => {
  const r = owedByGroup([
    order({ cancelled: true }),
    order({ lost: true }),
    order({ salePriceSynced: true }),
    order({ bgPaidAmount: 100, bgExpectedPayout: 100 }),
    order({ returns: [{ status: 'received', quantity: 1 }], commitmentLinks: [{ quantity: 1 }] }),
    order({ buyer: null }),
  ]);
  assert.deepEqual(r.rows, []);
  assert.equal(r.totals.total.count, 0);
  assert.deepEqual(r.short, { count: 0, amount: 0 });
});

test('an order with no expected amount is counted, never summed as $0', () => {
  const r = owedByGroup([order({ salePrice: null }), order({ salePrice: 40 })]);
  assert.deepEqual(r.rows[0].transit, { count: 2, amount: 40, noAmount: 1 });
  assert.deepEqual(r.totals.total, { count: 2, amount: 40, noAmount: 1 });
  assert.equal(owedAmount({ salePrice: null, bgExpectedPayout: null, bgPaidAmount: 5 }), null);
});

test('expected payout wins over sale price and paid is subtracted', () => {
  assert.equal(owedAmount({ salePrice: 100, bgExpectedPayout: 90, bgPaidAmount: 25.5 }), 64.5);
  assert.equal(owedAmount({ salePrice: 100, bgExpectedPayout: null, bgPaidAmount: null }), 100);
});

test('short-paid orders are listed separately, not owed', () => {
  const r = owedByGroup([
    order({ bgPaidAmount: 70, bgExpectedPayout: 100, bgShortPaid: 30 }),
    order({ bgPaidAmount: 90, bgExpectedPayout: 100, bgShortPaid: 10 }),
    order({ salePrice: 20 }),
  ]);
  assert.deepEqual(r.short, { count: 2, amount: 40 });
  assert.equal(r.totals.total.count, 1);
  assert.equal(r.totals.total.amount, 20);
});

test('groups are separate rows, sorted by dollars, and the totals row equals the sum of the rows', () => {
  const r = owedByGroup([
    order({ buyer: { name: 'Group A' }, salePrice: 10 }),
    order({ buyer: { name: 'Group B' }, salePrice: 300, overdueAt: '2020-01-01' }),
    order({ buyer: { name: 'Group B' }, salePrice: null, bgPaidAmount: 5, bgExpectedPayout: null, delivery: { deliveredOk: true, receivedOk: true } }),
    order({ buyer: null, bgCredited: true, salePrice: 7.25 }),
  ]);
  assert.deepEqual(r.rows.map(x => x.group), ['Group B', 'Group A', 'No group']);
  for (const k of [...OWED_COLUMNS, 'total'] as const) {
    assert.equal(r.totals[k].count, r.rows.reduce((s, x) => s + x[k].count, 0));
    assert.equal(r.totals[k].noAmount, r.rows.reduce((s, x) => s + x[k].noAmount, 0));
    assert.equal(r.totals[k].amount, Math.round(r.rows.reduce((s, x) => s + x[k].amount, 0) * 100) / 100);
  }
  assert.equal(r.totals.total.count, 4);
});
