import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueAsOf } from './snapshot.ts';
import { classifyStamp, datedEvents, goLivesOf } from '../stamps.ts';
import type { OrderForBooks } from '../orderPostings.ts';

test('the automatic snapshot is due at 23:55 Los Angeles time on December 31, and late through January 7', () => {
  assert.equal(dueAsOf(new Date('2027-01-01T07:54:59Z')), null); // 23:54
  assert.deepEqual(dueAsOf(new Date('2027-01-01T07:55:00Z')), { asOf: '2026-12-31', late: false });
  assert.deepEqual(dueAsOf(new Date('2027-01-01T08:00:00Z')), { asOf: '2026-12-31', late: true });
  assert.deepEqual(dueAsOf(new Date('2027-01-08T07:59:00Z')), { asOf: '2026-12-31', late: true });
  assert.equal(dueAsOf(new Date('2027-01-08T08:00:00Z')), null);
  assert.equal(dueAsOf(new Date('2026-12-31T20:00:00Z')), null);
});

const order = (o: Partial<OrderForBooks> = {}): OrderForBooks => ({
  id: 1, platform: 'Acme', orderDate: '2026-10-05T20:00:00Z', cost: 10, shippingCost: 0, salePrice: 12, buyerId: 1, cardId: null, cashbackAmount: 0, portalCashback: null,
  amexOfferDollars: null, bgPaidAmount: null, bfmrStatus: null, lost: false, cancelled: false, ignoredByRule: false, giftCards: [], returns: [], ...o,
});
const ctx = { goLives: new Set(['2027-01-01']), now: new Date('2027-01-10T20:00:00Z') };

test('stamps are told apart: guesses, go-live placeholders, amounts, untrue events, real and observed days', () => {
  const kind = (o: OrderForBooks, event: string, date: string, inferred = false) => classifyStamp(o, { event, date, inferred }, ctx);
  assert.equal(kind(order(), 'sold', '2026-12-31', true), 'inferred');
  assert.equal(kind(order(), 'sold', '2027-01-01'), 'placeholder');
  assert.equal(kind(order({ orderDate: '2027-01-01T20:00:00Z' }), 'sold', '2027-01-01'), 'observed', 'an order placed on go-live day really sold that day');
  assert.equal(kind(order(), 'cb:0:0:0:0', '2026-10-05'), 'amount');
  assert.equal(kind(order({ salePrice: null }), 'sold', '2026-10-09'), 'not_now');
  assert.equal(kind(order(), 'sold', '2026-10-09'), 'observed');
  assert.equal(kind(order({ bgPaidAmount: 12, bgPaidAt: '2027-01-01T20:00:00Z' }), 'paid', '2027-01-01'), 'real', 'the data says so itself');
});

test('an event takes the real date from the data, then a trusted stamp, then none', () => {
  const o = order({ bgPaidAmount: 12 });
  const e = datedEvents(o, [{ event: 'sold', date: '2026-11-20', inferred: false }], { paid: '2026-11-15' }, ctx);
  assert.deepEqual([...e], [['sold', '2026-11-15'], ['paid', '2026-11-15']], 'sold no later than paid');
  assert.equal(datedEvents(o, [{ event: 'sold', date: '2027-01-01', inferred: false }], undefined, ctx).size, 0);
});

test('every go-live a trial used is known: the setting, old openings, audited changes', () => {
  assert.deepEqual([...goLivesOf({ current: '2027-01-01', openingDates: ['2026-09-30'], audited: ['2026-11-01'] })].sort(), ['2026-10-01', '2026-11-01', '2027-01-01']);
});
