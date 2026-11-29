import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amountGap, matchesQuery, rankCandidates, LINK_PICK_LIMIT, type LinkCandidate } from './linkCandidates.ts';

const c = (o: Partial<LinkCandidate> & { orderId: number }): LinkCandidate => ({
  key: o.returnId != null ? `r:${o.returnId}` : `o:${o.orderId}`, kind: 'charge', orderNumber: null, platform: 'Shop', day: '2026-05-10',
  item: null, cents: 1000, tags: [], body: { action: 'link', orderId: o.orderId }, ...o,
});
const row = { cents: 1000, day: '2026-05-12' };

test('amount gap: 0 inside the range, the distance outside it, infinite when not known', () => {
  assert.equal(amountGap({ cents: 1000 }, 1000), 0);
  assert.equal(amountGap({ cents: 1000, maxCents: 1100 }, 1050), 0);
  assert.equal(amountGap({ cents: 1000, maxCents: 1100 }, 1150), 50);
  assert.equal(amountGap({ cents: 1000 }, 900), 100);
  assert.equal(amountGap({ cents: null }, 900), Number.POSITIVE_INFINITY);
});

test('the text matches the #id, r#return, order number, or every word of the item, shop and tags', () => {
  const x = c({ orderId: 42, orderNumber: 'AB-123-XY', item: 'Blue widget large', platform: 'Acme', tags: ['partly charged'] });
  assert.ok(matchesQuery(x, ''));
  assert.ok(matchesQuery(x, '42'));
  assert.ok(matchesQuery(x, '#42'));
  assert.ok(!matchesQuery(x, '#4'));
  assert.ok(matchesQuery(x, 'ab-123'));
  assert.ok(matchesQuery(x, 'widget acme'));
  assert.ok(!matchesQuery(x, 'widget other'));
  assert.ok(!matchesQuery(x, 'r#42'), 'r# names a return, not an order');
  assert.ok(matchesQuery(c({ orderId: 42, returnId: 7, kind: 'refund' }), 'r#7'));
});

test('ranking: the one named first, then exact fits by day, then near ones by amount, then the rest by day', () => {
  const named = c({ orderId: 5, cents: 99999, day: '2025-01-01', orderNumber: 'N-5' });
  const fitFar = c({ orderId: 6, cents: 1000, day: '2026-03-01' });
  const fitNear = c({ orderId: 7, cents: 1000, day: '2026-05-11' });
  const nearClose = c({ orderId: 8, cents: 1010, day: '2026-05-01' });
  const nearOff = c({ orderId: 9, cents: 5000, day: '2026-05-12' });
  const old = c({ orderId: 10, cents: 1001, day: '2026-01-01' });
  const all = [old, nearOff, nearClose, fitFar, fitNear, named];
  assert.deepEqual(rankCandidates(all, row).map(x => x.orderId), [7, 6, 8, 9, 10, 5]);
  assert.deepEqual(rankCandidates(all, row, 'n-5').map(x => x.orderId), [5]);
  assert.deepEqual(rankCandidates(all, row, '#10').map(x => x.orderId), [10]);
});

test('a range fits when the row is anywhere inside it; an unknown amount goes last among the near', () => {
  const range = c({ orderId: 1, cents: 900, maxCents: 1100, day: '2026-04-01' });
  const unknown = c({ orderId: 2, cents: null, day: '2026-05-12' });
  const close = c({ orderId: 3, cents: 1200, day: '2026-05-12' });
  assert.deepEqual(rankCandidates([unknown, close, range], row).map(x => x.orderId), [1, 3, 2]);
});

test('at most the limit, and ties keep a fixed order', () => {
  const many = Array.from({ length: LINK_PICK_LIMIT + 5 }, (_, i) => c({ orderId: i + 1 }));
  const out = rankCandidates(many, row);
  assert.equal(out.length, LINK_PICK_LIMIT);
  assert.deepEqual(out.slice(0, 3).map(x => x.orderId), [LINK_PICK_LIMIT + 5, LINK_PICK_LIMIT + 4, LINK_PICK_LIMIT + 3]);
});
