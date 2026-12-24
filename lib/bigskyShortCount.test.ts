import test from 'node:test';
import assert from 'node:assert/strict';
import { bigskyShortCount } from './bigskyShortCount.ts';

const NOW = new Date('2026-06-20T18:00:00Z');
const day = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const A = '1Z0000000000000001', B = '1Z0000000000000002';
const scan = (quantity: number, trackingNumbers: string[], ago = 7, itemUpc = 'X') =>
  [{ itemUpc, fulfillments: [{ id: 'f', quantity, date: day(ago).toISOString(), scanId: 's', trackingNumbers }] }];
const link = (quantity: number, itemUpc = 'X', autoLinked = false) => ({ quantity, autoLinked, commitment: { itemUpc } });
const order = (trackingNumbers: string, quantity = 2, expectedDeliveryEnd: Date | null = null) =>
  ({ trackingNumbers, expectedDeliveryEnd, bigSkyLinks: [link(quantity)], returns: [] as { quantity: number }[] });

test('one of two units counted is one short, since the scan', () => {
  assert.deepEqual(bigskyShortCount(order(A), scan(1, [A]), [], NOW), { units: 1, since: day(7) });
});

test('nothing scanned yet, or everything counted, is not short', () => {
  assert.equal(bigskyShortCount(order(A), scan(1, [B]), [], NOW), null);
  assert.equal(bigskyShortCount(order(A), scan(2, [A]), [], NOW), null);
});

test('one item counted on two commitments is not short, also after the linker adds its own link', () => {
  const split = [...scan(1, [A]), ...scan(1, [A])];
  assert.equal(bigskyShortCount(order(A), split, [], NOW), null);
  assert.equal(bigskyShortCount({ ...order(A), bigSkyLinks: [link(2), link(1, 'X', true)] }, split, [], NOW), null);
});

test('a scan of another item does not cover the missing unit', () => {
  assert.equal(bigskyShortCount(order(A), [...scan(1, [A]), ...scan(1, [A], 7, 'Y')], [], NOW)?.units, 1);
});

test('a unit the store refunded is not missing', () => {
  assert.equal(bigskyShortCount({ ...order(A), returns: [{ quantity: 1 }] }, scan(1, [A]), [], NOW), null);
  assert.equal(bigskyShortCount({ ...order(A, 3), returns: [{ quantity: 1 }] }, scan(1, [A]), [], NOW)?.units, 1);
});

test('quiet through the store\'s own delivery date, back the day after', () => {
  assert.equal(bigskyShortCount(order(A, 2, new Date('2026-06-20T00:00:00Z')), scan(1, [A]), [], NOW), null);
  assert.equal(bigskyShortCount(order(A, 2, new Date('2026-06-19T00:00:00Z')), scan(1, [A]), [], NOW)?.units, 1);
});

test('a second box on its way or just delivered is not missing yet; one delivered days ago or never seen is', () => {
  const two = order(`${A}, ${B}`);
  assert.equal(bigskyShortCount(two, scan(1, [A]), [], NOW), null);
  assert.equal(bigskyShortCount(two, scan(1, [A]), [{ trackingNumber: B, deliveredAt: day(1) }], NOW), null);
  assert.equal(bigskyShortCount(two, scan(1, [A]), [{ trackingNumber: B, deliveredAt: day(5) }], NOW)?.units, 1);
  assert.equal(bigskyShortCount(two, scan(1, [A], 20), [], NOW)?.units, 1);
});
