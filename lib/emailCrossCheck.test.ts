import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCrossCheckRequest, compareExtraction, crossCheckRef, maskOrderNumber, parseExtraction, submitFailure, CROSSCHECK_GIVE_UP_MS, type ImporterSnapshot } from './emailCrossCheck.ts';

const snap = (o: Partial<ImporterSnapshot> = {}): ImporterSnapshot => ({ kind: 'ordered', platform: 'Amazon', orderNumber: '111-0000001-0000002', cost: 50, itemDescription: 'Acme Widget Deluxe', trackingNumbers: [], ...o });
const answer = (o: Record<string, unknown> = {}) => parseExtraction({ kind: 'order_confirmation', order_number: 'ORDER-A', order_total: 50, items: ['Acme Widget Deluxe, 2 pack'], quantities: [1], tracking_numbers: [], ...o })!;

test('a reward email the importer made an order from is a kind mismatch', () => {
  const c = compareExtraction(snap({ cost: 10 }), answer({ kind: 'promo_reward', order_total: 10, items: [] }));
  assert.equal(c.fields.kind, 'mismatch');
  assert.equal(c.verdict, 'mismatch');
});

test('a clean order confirmation matches', () => {
  const c = compareExtraction(snap(), answer());
  assert.deepEqual(c.fields, { kind: 'match', orderNumber: 'match', money: 'match', items: 'match', tracking: 'skip' });
  assert.equal(c.verdict, 'match');
});

test('money matches to the cent and differs beyond it', () => {
  assert.equal(compareExtraction(snap({ cost: 49.99 }), answer({ order_total: '$49.99' })).fields.money, 'match');
  assert.equal(compareExtraction(snap({ cost: 49.99 }), answer({ order_total: 50.004 })).fields.money, 'mismatch');
  assert.equal(compareExtraction(snap({ cost: 10 }), answer({ order_total: 50 })).verdict, 'mismatch');
  // no cost written, or no total found: not a disagreement
  assert.equal(compareExtraction(snap({ cost: 0 }), answer()).fields.money, 'skip');
  assert.equal(compareExtraction(snap(), answer({ order_total: null })).fields.money, 'skip');
  assert.equal(compareExtraction(snap({ cost: 30, merchandiseSubtotal: 50 }), answer()).fields.money, 'match');
});

test('order numbers are compared normalized; another number is a mismatch; a placeholder says nothing', () => {
  assert.equal(compareExtraction(snap(), answer({ order_number: '1110000001 0000002' })).fields.orderNumber, 'match');
  assert.equal(compareExtraction(snap(), answer({ order_number: '999-1111111-2222222' })).verdict, 'mismatch');
  assert.equal(compareExtraction(snap(), answer({ order_number: '[number]' })).fields.orderNumber, 'skip');
  assert.equal(compareExtraction(snap(), answer({ order_number: null })).fields.orderNumber, 'skip');
});

test('shipped mail may restate the order; cancelled mail may not read as shipped', () => {
  assert.equal(compareExtraction(snap({ kind: 'shipped', cost: 0 }), answer({ kind: 'order_confirmation' })).fields.kind, 'match');
  assert.equal(compareExtraction(snap({ kind: 'cancelled' }), answer({ kind: 'shipped' })).fields.kind, 'mismatch');
});

test('items by shared words, tracking by normalized number; neither alone makes a mismatch', () => {
  const c = compareExtraction(snap({ trackingNumbers: ['1Z 999AA10123456784'] }), answer({ items: ['Other thing'], tracking_numbers: ['1z999aa10123456784'] }));
  assert.equal(c.fields.items, 'mismatch');
  assert.equal(c.fields.tracking, 'match');
  assert.equal(c.verdict, 'match');
});

test('maskOrderNumber hides the importer order number in any spacing', () => {
  assert.equal(maskOrderNumber('Order 111-0000001-0000002 and 1110000001 0000002', '111-0000001-0000002'), 'Order ORDER-A and ORDER-A');
  assert.equal(maskOrderNumber('abc 12', '12'), 'abc 12');
});

test('parseExtraction rejects an unknown kind and a non-object', () => {
  assert.equal(parseExtraction({ kind: 'invoice' }), null);
  assert.equal(parseExtraction('x'), null);
});

test('the request is local only: no paid fallback fields', () => {
  const r = buildCrossCheckRequest('msg-1', 'text') as Record<string, unknown>;
  for (const k of ['fallback', 'paid_now', 'escalate_if']) assert.equal(k in r, false);
  assert.equal(r.app, 'resell');
  assert.deepEqual(r.required, ['kind', 'items', 'tracking_numbers']);
  assert.match(String(r.ref), /^crosscheck:[0-9a-f]{20}$/);
  assert.equal(r.ref, crossCheckRef('msg-1'));
});

test('a queue failure parks the row for retry and stops the run when the queue is unusable', () => {
  const row = { attempts: 0, createdAt: new Date(Date.now() - 1000) };
  const down = submitFailure(row, new Error('connection reset'), Date.now());
  assert.deepEqual([down.status, down.stop, down.attempts], ['retry', true, 1]);
  const busy = submitFailure(row, Object.assign(new Error('x'), { status: 429 }), Date.now());
  assert.deepEqual([busy.status, busy.error, busy.stop], ['retry', 'queue 429', true]);
  const refused = submitFailure(row, Object.assign(new Error('x'), { status: 422 }), Date.now());
  assert.deepEqual([refused.status, refused.stop], ['retry', false]);
});

test('a row gives up with a recorded reason: after the deadline, or after repeated refusals', () => {
  const late = submitFailure({ attempts: 1, createdAt: new Date(Date.now() - CROSSCHECK_GIVE_UP_MS - 1000) }, new Error('x'), Date.now());
  assert.deepEqual([late.status, late.error], ['failed', 'timeout']);
  const many = submitFailure({ attempts: 4, createdAt: new Date() }, Object.assign(new Error('x'), { status: 422 }), Date.now());
  assert.deepEqual([many.status, many.error], ['failed', 'queue 422']);
});
