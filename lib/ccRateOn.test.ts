import test from 'node:test';
import assert from 'node:assert/strict';
import { rateOn, ratesQuery, type CcRateItem } from './ccRateOn.ts';

const hist: CcRateItem[] = [
  { id: 2, value: 100, rate: 0.92, startDate: '2026-09-25T02:48:31Z' },
  { id: 1, value: 100, rate: 0.9, startDate: '2026-08-02T14:10:05Z', endDate: '2026-09-25T02:48:31Z' },
  { id: 3, value: 50, rate: 0.85, startDate: '2026-08-02T14:10:05Z', endDate: '2026-08-20T00:00:00Z' },
];

test('exact start is included', () => {
  assert.equal(rateOn(hist, 'Acme', 100, '2026-08-02T14:10:05Z'), 0.9);
});
test('exact end is exclusive: the next rate takes over', () => {
  assert.equal(rateOn(hist, 'Acme', 100, '2026-09-25T02:48:31Z'), 0.92);
  assert.equal(rateOn(hist, 'Acme', 100, '2026-09-25T02:48:30Z'), 0.9);
});
test('open-ended rate is still in effect', () => {
  assert.equal(rateOn(hist, 'Acme', 100, new Date('2030-01-01T00:00:00Z')), 0.92);
});
test('gap with no rate gives null', () => {
  assert.equal(rateOn(hist, 'Acme', 100, '2026-07-01T00:00:00Z'), null);
  assert.equal(rateOn(hist, 'Acme', 50, '2026-08-20T00:00:00Z'), null);
});
test('face value must match; two values stay apart', () => {
  assert.equal(rateOn(hist, 'Acme', 50, '2026-08-10T00:00:00Z'), 0.85);
  assert.equal(rateOn(hist, 'Acme', 100, '2026-08-10T00:00:00Z'), 0.9);
  assert.equal(rateOn(hist, 'Acme', 25, '2026-08-10T00:00:00Z'), null);
  assert.equal(rateOn(hist, 'Acme', 100.005, '2026-08-10T00:00:00Z'), 0.9);
});
test('brand matched like current buy orders when items carry a brand', () => {
  const h: CcRateItem[] = [
    { id: 1, value: 25, rate: 0.8, startDate: '2026-01-01T00:00:00Z', brand: { name: 'Fake Mart' } },
    { id: 2, value: 25, rate: 0.7, startDate: '2026-01-01T00:00:00Z', brand: { name: 'Other Shop' } },
  ];
  assert.equal(rateOn(h, 'fake  mart', 25, '2026-02-01T00:00:00Z'), 0.8);
  assert.equal(rateOn(h, 'Nope', 25, '2026-02-01T00:00:00Z'), null);
  assert.equal(rateOn(h, '', 25, '2026-02-01T00:00:00Z'), null);
});
test('overlap: highest rate wins, ties go to the lowest id; bad instant gives null', () => {
  const h: CcRateItem[] = [
    { id: 9, value: 10, rate: 0.8, startDate: '2026-01-01T00:00:00Z' },
    { id: 4, value: 10, rate: 0.8, startDate: '2026-01-01T00:00:00Z' },
    { id: 5, value: 10, rate: 0.7, startDate: '2026-01-01T00:00:00Z' },
  ];
  assert.equal(rateOn(h, 'Acme', 10, '2026-02-01T00:00:00Z'), 0.8);
  assert.equal(rateOn(h, 'Acme', 10, 'garbage'), null);
});

test('ratesQuery builds the windowed path', () => {
  assert.equal(
    ratesQuery({ brand: 136, start: '2026-10-14T04:00:00Z', end: '2026-11-15T05:00:00Z' }),
    '/Api/Rates?brand=136&activeDuring.start=2026-10-14T04:00:00Z&activeDuring.end=2026-11-15T05:00:00Z&pageSize=0',
  );
  assert.equal(ratesQuery({ brand: 7, end: '2026-11-15T05:00:00Z' }), '/Api/Rates?brand=7&activeDuring.end=2026-11-15T05:00:00Z&pageSize=0');
  assert.equal(ratesQuery({ brand: 7, start: '2026-11-15T05:00:00Z' }), '/Api/Rates?brand=7&activeDuring.start=2026-11-15T05:00:00Z&pageSize=0');
  assert.equal(ratesQuery({ brand: 7, date: '2026-11-15T05:00:00Z', page: 2 }), '/Api/Rates?brand=7&date=2026-11-15T05:00:00Z&pageSize=0&page=2');
});
