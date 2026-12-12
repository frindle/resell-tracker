import test from 'node:test';
import assert from 'node:assert/strict';
import { cheaperFills, cheaperFillLine, type FillCommitment } from './bgCheaperFill.ts';

const day = (d: number) => new Date(Date.UTC(2026, 0, d));
const link = (orderId: number, quantity: number, credited = true, at = 10) => ({ orderId, quantity, credited, creditedAt: day(at) });
const cm = (p: Partial<FillCommitment> & { id: number }): FillCommitment => ({ dealId: 'DL-1', count: 2, fulfilled: 0, unitPay: 100, createdAt: day(p.id), links: [], ...p });

test('BG filled the older cheaper commitment with units of an order linked to the pricier one', () => {
  // order 7 is linked to the $100 commitment; BG recorded its unit on the older $90 one.
  const f = cheaperFills([cm({ id: 1, unitPay: 90, fulfilled: 1 }), cm({ id: 2, unitPay: 100, fulfilled: 0, links: [link(7, 1)] })]);
  assert.deepEqual(f, [{ orderId: 7, plannedCommitmentId: 2, filledCommitmentId: 1, units: 1, plannedUnit: 100, filledUnit: 90, lower: 10 }]);
  assert.equal(cheaperFillLine(7, f[0]), 'BG filled #7 on a $90.00 commitment, planned $100.00: payout $10.00 lower');
});

test('nothing when the counters match the links, the fill is pricier, newer, or a different deal', () => {
  assert.deepEqual(cheaperFills([cm({ id: 1, unitPay: 90, fulfilled: 1, links: [link(5, 1)] }), cm({ id: 2, links: [link(7, 1)], fulfilled: 1 })]), []);
  // filled commitment is pricier than the planned one: payout goes up, not down
  assert.deepEqual(cheaperFills([cm({ id: 1, unitPay: 110, fulfilled: 1 }), cm({ id: 2, unitPay: 100, links: [link(7, 1)] })]), []);
  // the cheaper commitment is newer than the planned one: BG fills the oldest first, so not this
  assert.deepEqual(cheaperFills([cm({ id: 1, unitPay: 100, links: [link(7, 1)] }), cm({ id: 2, unitPay: 90, fulfilled: 1, createdAt: day(30) })]), []);
  assert.deepEqual(cheaperFills([cm({ id: 1, unitPay: 90, fulfilled: 1, dealId: 'DL-2' }), cm({ id: 2, links: [link(7, 1)] })]), []);
  // an order not fully credited is not judged
  assert.deepEqual(cheaperFills([cm({ id: 1, unitPay: 90, fulfilled: 1 }), cm({ id: 2, links: [link(7, 1, false)] })]), []);
});

test('only the displaced units count, latest credited order first', () => {
  const f = cheaperFills([
    cm({ id: 1, unitPay: 90, count: 3, fulfilled: 1 }),
    cm({ id: 2, unitPay: 100, count: 3, fulfilled: 1, links: [link(7, 1, true, 5), link(8, 1, true, 20), link(9, 1, true, 12)] }),
  ]);
  assert.deepEqual(f.map(x => [x.orderId, x.units, x.lower]), [[8, 1, 10]]);
});
