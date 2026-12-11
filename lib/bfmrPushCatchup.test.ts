import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoPushBlock } from './bfmrAutoPushGate.ts';
import { catchUpWith, pickCatchupLinks, type CatchupLink } from './bfmrPushCatchup.ts';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const ago = (days: number) => new Date(NOW - days * 86400000);
const link = (id: number, days: number, extra: Partial<CatchupLink> = {}): CatchupLink => ({
  id, orderId: id, reservationId: id, createdAt: ago(days), orderNumber: '111-2223334-5556667', buyer: 'BFMR',
  reservation: { status: 'reserved', bfmrOrderId: null, dealId: 'd', itemId: 'i' }, siblings: [], ...extra,
});

test('catch-up picks only not_sent links created within 7 days', () => {
  const picked = pickCatchupLinks([
    link(1, 1),
    link(2, 8), // too old
    link(3, 1, { reservation: { status: 'purchased', bfmrOrderId: '111-2223334-5556667' } }), // sent
    link(4, 1, { siblings: [{ status: 'purchased', bfmrOrderId: '111-2223334-5556667' }] }), // sent on a sibling
    link(5, 1, { orderNumber: null }), // no order number
    link(6, 1, { reservation: { status: 'cancelled', bfmrOrderId: null } }), // dead
    link(7, 1, { reservation: { status: 'reserved', bfmrOrderId: '999-8887776-6665554' } }), // different number
  ], NOW);
  assert.deepEqual(picked.map(l => l.id), [1]);
});

test('catch-up pushes at most 10 links per run, oldest first, and one failure does not stop the rest', async () => {
  const all = Array.from({ length: 14 }, (_, i) => link(i + 1, 6 - i * 0.1));
  const pushed: number[] = [];
  const n = await catchUpWith(async () => all, async l => { pushed.push(l.id); if (l.id === 2) throw new Error('boom'); }, NOW);
  assert.equal(n, 10);
  assert.equal(pushed.length, 10);
  assert.deepEqual(pushed, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('catch-up skips an order with no buyer or a non-BFMR buyer', () => {
  const picked = pickCatchupLinks([link(1, 1, { buyer: null }), link(2, 1, { buyer: 'Someone Else' }), link(3, 1)], NOW);
  assert.deepEqual(picked.map(l => l.id), [3]);
});

test('catch-up skips an order whose rows are not one BFMR deal item', () => {
  const picked = pickCatchupLinks([
    link(1, 1, { siblings: [{ status: 'reserved', bfmrOrderId: null, dealId: 'd', itemId: 'other' }] }),
    link(2, 1, { otherGroupLinks: 1 }),
    link(3, 1),
  ], NOW);
  assert.deepEqual(picked.map(l => l.id), [3]);
});

test('autoPushBlock: needs an order number and never overwrites one', () => {
  assert.equal(autoPushBlock('111-2223334-5556667', null), null);
  assert.ok(autoPushBlock(null, null));
  assert.ok(autoPushBlock('111-2223334-5556667', '999-8887776-6665554'));
});
