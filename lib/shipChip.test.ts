import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shipChip, isShippedSource, type ShipChipInput } from './shipChip.ts';

const NOW = Date.parse('2026-12-04T18:00:00Z');
const base: ShipChipInput = { group: true, hasTracking: false, received: false, shippedSignal: false, deliveryDeadline: null, now: NOW };
const chip = (o: Partial<ShipChipInput>) => shipChip({ ...base, ...o });

test('group, not shipped, deadline: Ships By in its colour', () => {
  assert.deepEqual(chip({ deliveryDeadline: '2026-12-13T00:00:00Z' }), {
    kind: 'ships_by', label: 'Ships By Dec 13', tone: 'normal', title: 'Group delivery deadline: Dec 13',
  });
  assert.equal(chip({ deliveryDeadline: '2026-12-06T00:00:00Z' })?.tone, 'near');
  const late = chip({ deliveryDeadline: '2026-12-01T00:00:00Z' });
  assert.equal(late?.tone, 'overdue');
  assert.equal(late?.label, 'Ships By Dec 1 · Overdue');
});

test('group, not shipped, no deadline: neutral Pending shipment', () => {
  const c = chip({});
  assert.equal(c?.kind, 'pending_shipment');
  assert.equal(c?.label, 'Pending shipment');
  assert.equal(c?.tone, 'neutral');
});

test('group, shipped signal but no tracking number: alert, even with a deadline', () => {
  for (const deliveryDeadline of [null, '2026-12-13T00:00:00Z']) {
    const c = chip({ shippedSignal: true, deliveryDeadline });
    assert.equal(c?.kind, 'shipped_no_tracking');
    assert.equal(c?.label, 'Shipped, no tracking #');
    assert.equal(c?.tone, 'alert');
  }
});

test('tracking present or already received: no chip, the delivery badges speak', () => {
  assert.equal(chip({ hasTracking: true, deliveryDeadline: '2026-12-13T00:00:00Z' }), null);
  assert.equal(chip({ hasTracking: true, shippedSignal: true }), null);
  assert.equal(chip({ received: true }), null);
});

test('not a group order: Ships By when there is a deadline, otherwise nothing', () => {
  assert.equal(chip({ group: false, deliveryDeadline: '2026-12-13T00:00:00Z' })?.kind, 'ships_by');
  assert.equal(chip({ group: false }), null);
  assert.equal(chip({ group: false, shippedSignal: true }), null);
});

test('a junk deadline is treated as none', () => {
  assert.equal(chip({ deliveryDeadline: 'garbage' })?.kind, 'pending_shipment');
});

test('shipped sources', () => {
  assert.equal(isShippedSource('email'), true);
  assert.equal(isShippedSource('carrier'), true);
  assert.equal(isShippedSource('amazon-page'), false);
  assert.equal(isShippedSource(null), false);
});

import { orderStage, type StageInput } from './shipChip.ts';

const none: StageInput = { cancelled: false, processed: false, received: false, delivered: false, hasTracking: false, shippedSignal: false };
const st = (o: Partial<StageInput>) => orderStage({ ...none, ...o });

test('each stage', () => {
  assert.equal(st({}), 'pending_shipment');
  assert.equal(st({ shippedSignal: true }), 'shipped_no_tracking');
  assert.equal(st({ hasTracking: true }), 'shipped');
  assert.equal(st({ delivered: true }), 'delivered');
  assert.equal(st({ received: true }), 'received');
  assert.equal(st({ processed: true }), 'processed');
});

test('precedence: processed > received > delivered > shipped > shipped, no tracking > pending', () => {
  const all = { processed: true, received: true, delivered: true, hasTracking: true, shippedSignal: true };
  assert.equal(st(all), 'processed');
  assert.equal(st({ ...all, processed: false }), 'received');
  assert.equal(st({ ...all, processed: false, received: false }), 'delivered');
  assert.equal(st({ ...all, processed: false, received: false, delivered: false }), 'shipped');
  assert.equal(st({ shippedSignal: true, hasTracking: false }), 'shipped_no_tracking');
});

test('cancelled: plain unless delivery or group evidence exists, then an alert', () => {
  assert.equal(st({ cancelled: true }), 'cancelled');
  assert.equal(st({ cancelled: true, hasTracking: true, shippedSignal: true }), 'cancelled');
  assert.equal(st({ cancelled: true, delivered: true }), 'cancelled_delivered');
  assert.equal(st({ cancelled: true, received: true }), 'cancelled_delivered');
  assert.equal(st({ cancelled: true, processed: true }), 'cancelled_delivered');
});
