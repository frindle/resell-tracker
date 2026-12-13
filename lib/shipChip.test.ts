import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shipChip, shipChipFor, type ShipChipInput } from './shipChip.ts';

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

test('Ships By turns overdue on the Los Angeles calendar day, not at 00:00 UTC', () => {
  const dl = '2026-12-09T00:00:00Z';
  const at = (now: string) => chip({ deliveryDeadline: dl, now: Date.parse(now) });
  const due = at('2026-12-10T07:30:00Z'); // Dec 9 23:30 PST
  assert.equal(due?.label, 'Ships By Dec 9');
  assert.equal(due?.tone, 'near');
  assert.equal(at('2026-12-10T00:30:00Z')?.label, 'Ships By Dec 9'); // 4:30pm PST, the old UTC rule flipped here
  const late = at('2026-12-10T08:30:00Z'); // Dec 10 00:30 PST
  assert.equal(late?.label, 'Ships By Dec 9 · Overdue');
  assert.equal(late?.tone, 'overdue');
  // Across the spring-forward day: 23:30 PDT Mar 8 is still due, 00:30 PDT Mar 9 is overdue.
  assert.equal(chip({ deliveryDeadline: '2026-03-08T00:00:00Z', now: Date.parse('2026-03-09T06:30:00Z') })?.tone, 'near');
  assert.equal(chip({ deliveryDeadline: '2026-03-08T00:00:00Z', now: Date.parse('2026-03-09T07:30:00Z') })?.tone, 'overdue');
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

import { orderStage, type StageInput } from './shipChip.ts';

const none: StageInput = { cancelled: false, processed: false, received: false, delivered: false, notReceived: false, hasTracking: false, shippedSignal: false };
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
  assert.equal(st({ cancelled: true, delivered: true, notReceived: true }), 'cancelled');
});

const DAY = 24 * 60 * 60 * 1000;

test('older group order, no tracking, no shippedAt: red No tracking; a day-old one is not', () => {
  const old = chip({ orderDate: new Date(NOW - 11 * DAY).toISOString() });
  assert.equal(old?.kind, 'no_tracking');
  assert.equal(old?.tone, 'overdue');
  const oldWithDeadline = chip({ orderDate: new Date(NOW - 11 * DAY).toISOString(), deliveryDeadline: '2026-12-30T00:00:00Z' });
  assert.equal(oldWithDeadline?.kind, 'no_tracking');
  const fresh = chip({ orderDate: new Date(NOW - 1 * DAY).toISOString() });
  assert.equal(fresh?.kind, 'pending_shipment');
  assert.notEqual(fresh?.tone, 'overdue');
});

test('group order past its expected delivery with no tracking is red', () => {
  assert.equal(chip({ orderDate: new Date(NOW - DAY).toISOString(), expectedLate: true })?.kind, 'no_tracking');
});

test('non-group old order gets no No tracking chip', () => {
  assert.equal(chip({ group: false, orderDate: new Date(NOW - 11 * DAY).toISOString() }), null);
});

const facts = { group: true, hasTracking: false, shippedAt: null, deliveryDeadline: null, orderDate: null, expectedLate: false, now: NOW } as const;

test('wiring: delivered group order without tracking is amber, not silent', () => {
  const c = shipChipFor({ ...facts, stage: 'delivered' });
  assert.equal(c?.label, 'Delivered, no tracking #');
  assert.equal(c?.tone, 'alert');
});

test('wiring: delivered with tracking, received and processed show no chip', () => {
  assert.equal(shipChipFor({ ...facts, stage: 'delivered', hasTracking: true }), null);
  assert.equal(shipChipFor({ ...facts, stage: 'received' }), null);
  assert.equal(shipChipFor({ ...facts, stage: 'processed' }), null);
});

test('wiring: shippedAt and age flow through to the chip', () => {
  assert.equal(shipChipFor({ ...facts, stage: 'shipped_no_tracking', shippedAt: '2026-12-01T00:00:00Z' })?.label, 'Shipped, no tracking #');
  assert.equal(shipChipFor({ ...facts, stage: 'pending_shipment', orderDate: new Date(NOW - 11 * DAY) })?.kind, 'no_tracking');
  assert.equal(shipChipFor({ ...facts, stage: 'pending_shipment', orderDate: new Date(NOW - DAY) })?.kind, 'pending_shipment');
});

test('a delivered non-group order with no tracking and a deadline gets no chip; an undelivered one past its deadline is still Overdue', () => {
  const nonGroup = { group: false, deliveryDeadline: '2026-12-01T00:00:00Z' };
  assert.equal(chip({ ...nonGroup, delivered: true }), null);
  const late = chip({ ...nonGroup, delivered: false });
  assert.equal(late?.kind, 'ships_by');
  assert.equal(late?.label, 'Ships By Dec 1 · Overdue');
  assert.equal(late?.tone, 'overdue');
});
