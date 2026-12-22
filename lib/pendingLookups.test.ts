import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pendingLookupsFor, pendingLookupLabel } from './pendingLookups.ts';
import { AUTO_FAST_RUNS, AUTO_SLOW_AFTER_MS } from './amazonVisitPlan.ts';

const NOW = new Date('2026-01-10T12:00:00Z');
const NO = '111-0000000-0000001';
const entry = (o: object = {}) => ({ order: NO, stages: ['track'], done: [], autoTried: [], queuedAt: '2026-01-10T11:00:00Z', dueAt: '2026-01-10T13:00:00Z', ...o });
const st = (entries: object[], extra: object = {}) => JSON.stringify({ entries, ...extra });
const ord = (o: object = {}) => ({ orderNumber: NO, trackingNumbers: null, ...o });
const get = (json: string, orders = [ord()], stores: string[] = []) => pendingLookupsFor(json, orders, NOW, stores).get('11100000000000001');

test('track stage is a shipping scrape, detail only is an order scrape', () => {
  assert.equal(get(st([entry()]))?.kind, 'shipping');
  assert.equal(get(st([entry({ stages: ['detail'] })]))?.kind, 'order');
  assert.equal(get(st([entry({ stages: ['detail', 'track'] })]))?.kind, 'shipping');
});
test('digits matching ignores dashes and whitespace', () => {
  assert.ok(get(st([entry({ order: '111 0000000 0000001' })]), [ord({ orderNumber: '111-0000000-0000001' })]));
  assert.equal(get(st([entry({ order: '111-0000000-0000002' })])), undefined);
});
test('paused flag follows state.pausedAt', () => {
  assert.equal(get(st([entry()], { pausedAt: NOW.toISOString() }))?.paused, true);
  assert.equal(get(st([entry()]))?.paused, false);
});
test('order with tracking hides shipping but not order scrape', () => {
  assert.equal(get(st([entry()]), [ord({ trackingNumbers: '1Z999' })]), undefined);
  assert.ok(get(st([entry({ stages: ['detail'] })]), [ord({ trackingNumbers: '1Z999' })]));
});
test('no stages, cancelled, or missing order: nothing', () => {
  assert.equal(get(st([entry({ stages: [] })])), undefined);
  assert.equal(get(st([entry()]), [ord({ cancelled: true })]), undefined);
  assert.equal(get('garbage'), undefined);
});
test('a slowed order (old, or many runs) is still shown, next looked at a day after its last visit', () => {
  const slow = { dueAt: '2026-01-10T09:00:00Z', lastVisitAt: '2026-01-10T11:30:00Z' };
  const old = new Date(NOW.getTime() - AUTO_SLOW_AFTER_MS - 1000).toISOString();
  assert.equal(get(st([entry({ ...slow, queuedAt: old })]))?.dueAt, '2026-01-11T11:30:00.000Z');
  assert.equal(get(st([entry({ ...slow, autoRuns: AUTO_FAST_RUNS })]))?.dueAt, '2026-01-11T11:30:00.000Z');
  assert.equal(get(st([entry({ ...slow, autoRuns: 1 })]))?.dueAt, '2026-01-10T17:30:00.000Z');
});
test('a recent visit pushes the time to 6 hours after it', () => {
  assert.equal(get(st([entry({ dueAt: '2026-01-10T09:00:00Z', lastVisitAt: '2026-01-10T11:30:00Z' })]))?.dueAt, '2026-01-10T17:30:00.000Z');
  assert.equal(get(st([entry({ lastVisitAt: '2026-01-10T01:00:00Z' })]))?.dueAt, '2026-01-10T13:00:00.000Z');
});
test('read page with only details left: no automatic look coming, nothing shown', () => {
  assert.equal(get(st([entry({ stages: ['detail'], lastReadAt: '2026-01-10T11:00:00Z' })])), undefined);
  assert.ok(get(st([entry({ lastReadAt: '2026-01-10T11:00:00Z' })])));
});
test('store lookups add order scrapes without a time', () => {
  const p = get('{}', [ord()], ['111-0000000-0000001']);
  assert.deepEqual(p, { kind: 'order', dueAt: null, paused: false });
});
test('labels', () => {
  const base = { kind: 'shipping' as const, dueAt: '2026-01-10T13:00:00Z', paused: false };
  const t = new Date(base.dueAt);
  const hh = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  assert.equal(pendingLookupLabel(base, 'long', NOW), `Shipping Scrape Scheduled ${hh}`);
  assert.equal(pendingLookupLabel(base, 'short', NOW), `Scrape ${hh}`);
  assert.equal(pendingLookupLabel({ ...base, kind: 'order' }, 'long', NOW), `Order Scrape Scheduled ${hh}`);
  assert.equal(pendingLookupLabel({ ...base, dueAt: '2026-01-10T11:00:00Z' }, 'long', NOW), 'Shipping Scrape Due');
  assert.equal(pendingLookupLabel({ ...base, paused: true }, 'long', NOW), 'Shipping Scrape Paused: click Sync Amazon');
  assert.equal(pendingLookupLabel({ ...base, paused: true }, 'short', NOW), 'Scrape Paused');
});

test('a stale entry of a finished or digital gift card order shows no badge; real gaps still do', () => {
  const json = st([entry({ stages: ['detail'] })]);
  const row = { cardId: 1, shippingAddress: null, cost: 10, itemDescription: 'Example eGift Card' };
  assert.equal(get(json, [ord(row)]), undefined);
  assert.ok(get(json, [ord({ ...row, cost: 0 })]));
  assert.ok(get(json, [ord({ ...row, itemDescription: 'Example Thing' })]));
  const done = [{ ccSubmittedAt: '2026-01-01T00:00:00Z', ccGiftCardId: 'x' }];
  assert.equal(get(json, [ord({ ...row, itemDescription: 'Example Thing', cardId: null, giftCards: done })]), undefined);
  assert.ok(get(json, [ord({ ...row, itemDescription: 'Example Thing', cardId: null, giftCards: [{ ccSubmittedAt: null }] })]));
});
