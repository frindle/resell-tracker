import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isDeadReservationStatus,
  reservationSubmitBlock,
  ghostReservedRowIds,
  orderNumberPushState,
  reservationConfirmed,
} from './bfmrReservationHealth.ts';

// Symptom 4: a reservation cancelled on BFMR must be shown as cancelled and never offer Submit.
test('dead statuses are cancelled / closed / returned (any case, spacing)', () => {
  for (const s of ['cancelled', 'Canceled', ' closed ', 'returned', 'return']) assert.equal(isDeadReservationStatus(s), true, s);
  for (const s of ['reserved', 'purchased', 'shipped', 'pkg received', 'paid', null, undefined]) assert.equal(isDeadReservationStatus(s), false, String(s));
});

test('submit is blocked for a cancelled reservation with a reason that says so', () => {
  const b = reservationSubmitBlock('cancelled');
  assert.ok(b && /cancel/i.test(b));
  assert.equal(reservationSubmitBlock('purchased'), null);
});

test('submit is blocked for a reservation BFMR no longer holds', () => {
  const b = reservationSubmitBlock('not_reserved');
  assert.ok(b && /not reserved/i.test(b));
});

// Symptom 2: a local 'reserved' row that a full BFMR pull no longer returns is not reserved.
test('ghostReservedRowIds flags reserved rows missing from a full pull', () => {
  const rows = [
    { id: 1, lineKey: 'a', status: 'reserved', purchaseId: null, shipmentId: null },
    { id: 2, lineKey: 'b', status: 'reserved', purchaseId: null, shipmentId: null },
    { id: 3, lineKey: 'c', status: 'reserved', purchaseId: 'P', shipmentId: null },
    { id: 4, lineKey: 'd', status: 'cancelled', purchaseId: null, shipmentId: null },
    { id: 5, lineKey: null, status: 'reserved', purchaseId: null, shipmentId: null },
  ];
  assert.deepEqual(ghostReservedRowIds(rows, new Set(['b'])), [1]);
});

test('ghostReservedRowIds flags nothing when the pull returned nothing at all', () => {
  const rows = [{ id: 1, lineKey: 'a', status: 'reserved', purchaseId: null, shipmentId: null }];
  assert.deepEqual(ghostReservedRowIds(rows, new Set()), []);
});

// Symptom 1: linked but the order number never reached BFMR.
test('orderNumberPushState: sent only when the reservation carries this order number', () => {
  assert.equal(orderNumberPushState('111-2223334-5556667', { status: 'purchased', bfmrOrderId: '111-2223334-5556667' }), 'sent');
  assert.equal(orderNumberPushState('111-2223334-5556667', { status: 'reserved', bfmrOrderId: null }), 'not_sent');
  assert.equal(orderNumberPushState('111-2223334-5556667', { status: 'reserved', bfmrOrderId: '' }), 'not_sent');
  assert.equal(orderNumberPushState('111-2223334-5556667', { status: 'reserved', bfmrOrderId: '999-8887776-6665554' }), 'not_sent');
  assert.equal(orderNumberPushState(null, { status: 'reserved', bfmrOrderId: null }), 'no_order_number');
  assert.equal(orderNumberPushState('111-2223334-5556667', { status: 'cancelled', bfmrOrderId: null }), 'dead');
});

// Symptom 2: BFMR's 2xx on the reserve POST is not proof; the item's capacity must drop.
test('reservationConfirmed needs BFMR capacity to drop by the reserved qty', () => {
  const before = { max_can_reserve: 3, remaining_reservations: 10 };
  assert.equal(reservationConfirmed(before, { max_can_reserve: 0, remaining_reservations: 7 }, 3), true);
  assert.equal(reservationConfirmed(before, { max_can_reserve: 3, remaining_reservations: 10 }, 3), false);
  assert.equal(reservationConfirmed(before, null, 3), false);
});
