import test from 'node:test';
import assert from 'node:assert/strict';

import { conflictingOrderNumber } from './bfmrOrderGuard.ts';
import { itemWaitingOnConfirmation } from './bfmrReserveBlock.ts';
import { restLinkRowUpdate } from './bfmrPushGate.ts';

test('D2: web guard: a different non-empty order_id on the live row is a conflict', () => {
  assert.equal(conflictingOrderNumber('1000002', '1000001'), '1000002');
  assert.equal(conflictingOrderNumber(' 1000002 ', '1000001'), '1000002');
});

test('D2: web guard: empty, null or the same number (any punctuation) is no conflict', () => {
  assert.equal(conflictingOrderNumber('', '1000001'), null);
  assert.equal(conflictingOrderNumber(null, '1000001'), null);
  assert.equal(conflictingOrderNumber(undefined, '1000001'), null);
  assert.equal(conflictingOrderNumber('1000001', '1000001'), null);
  assert.equal(conflictingOrderNumber('100-0001', '1000001'), null);
});

test('D7a: an unverified REST push marks the row stale for the next sync', () => {
  assert.deepEqual(restLinkRowUpdate({ split: false, unverified: true }, '1000001'), { bfmrOrderId: '1000001', lastSyncedAt: new Date(0) });
  assert.deepEqual(restLinkRowUpdate({ split: true }, '1000001'), { bfmrOrderId: '1000001', lastSyncedAt: new Date(0) });
  assert.deepEqual(restLinkRowUpdate({ split: false }, '1000001'), { bfmrOrderId: '1000001' });
});

const KEY = 'bfmr_unconfirmed_reserve:';
function fakeDb(settings: Array<{ key: string; value: string }>, last: Date | null) {
  return {
    setting: { findMany: async () => settings },
    bfmrReservation: { aggregate: async () => ({ _max: { lastSyncedAt: last } }) },
  };
}

test('D7b: an item flagged unconfirmed and not yet synced is waiting on confirmation', async () => {
  const db = fakeDb([{ key: KEY + '9001', value: '2026-12-01T10:00:00.000Z' }], null);
  assert.equal(await itemWaitingOnConfirmation(db, 9002, 9001), true);
  assert.equal(await itemWaitingOnConfirmation(db, 9002, 9009), false);
});

test('D7b: a sync completed after the flag clears the block', async () => {
  const db = fakeDb([{ key: KEY + '9001', value: '2026-12-01T10:00:00.000Z' }], new Date('2026-12-02T00:00:00Z'));
  assert.equal(await itemWaitingOnConfirmation(db, 9002, 9001), false);
});
