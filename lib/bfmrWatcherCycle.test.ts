import test from 'node:test';
import assert from 'node:assert/strict';

import { ReserveNotSentError } from './bfmrReservationHealth.ts';
import { runWatcherCycle, type ReserveOutcome, type WatcherDeps, type WatcherRow } from './bfmrWatcherCycle.ts';

const W: WatcherRow = { id: 9001, userId: 9002, dealSlug: 'deal-9001', dealTitle: 'Deal', itemId: 9003, itemName: 'Item', qty: 2 };

function harness(reserve: () => Promise<ReserveOutcome>) {
  const updates: Array<{ id: number; data: Record<string, unknown> }> = [];
  const actions: Array<Record<string, unknown>> = [];
  const pushes: string[] = [];
  let reserveCalls = 0;
  const deps: WatcherDeps = {
    listActive: async () => [W],
    getSetting: async (_u, key) => ({ value: key === 'bfmr_email' ? 'a@example.invalid' : key === 'bfmr_password' ? 'pw' : 'x' }),
    checkAndReserve: async () => { reserveCalls++; return reserve(); },
    updateWatcher: async (id, data) => { updates.push({ id, data }); },
    recordAction: async (a) => { actions.push(a); },
    outcomeOf: (e) => ({ result: 'error', error: String(e) }),
    notify: async (_u, _k, msg) => { pushes.push(msg); },
  };
  return { deps, updates, actions, pushes, calls: () => reserveCalls };
}

test('C3: an unconfirmed reserve deactivates the watcher', async () => {
  const h = harness(async () => ({ reserved: false, available: true, qtyReserved: 0, unconfirmed: true }));
  await runWatcherCycle(h.deps);
  assert.equal(h.updates.length, 1);
  assert.equal(h.updates[0].data.active, false);
  assert.match(String(h.updates[0].data.lastResult), /check BFMR/);
});

test('C3: a THROWN reserve (5xx/timeout, may have taken effect) deactivates the watcher with a check-BFMR reason', async () => {
  const h = harness(async () => { throw new Error('Reserve POST 502: bad gateway'); });
  await runWatcherCycle(h.deps);
  assert.equal(h.updates.length, 1);
  assert.equal(h.updates[0].data.active, false);
  assert.match(String(h.updates[0].data.lastResult), /check BFMR/);
  assert.match(String(h.updates[0].data.lastResult), /502/);
  assert.equal(h.actions.length, 1, 'the failure is still recorded');
  // a second cycle finds nothing active to retry in a real DB; here we only assert one attempt per cycle
  assert.equal(h.calls(), 1);
});

test('C3: a confirmed reserve still completes the watcher and notifies', async () => {
  const h = harness(async () => ({ reserved: true, available: true, qtyReserved: 2 }));
  await runWatcherCycle(h.deps);
  assert.equal(h.updates[0].data.active, false);
  assert.equal(h.updates[0].data.lastResult, 'Reserved 2');
  assert.ok(h.updates[0].data.reservedAt instanceof Date);
  assert.equal(h.pushes.length, 1);
});

test('C3: nothing available keeps the watcher active', async () => {
  const h = harness(async () => ({ reserved: false, available: false, qtyReserved: 0 }));
  await runWatcherCycle(h.deps);
  assert.equal(h.updates[0].data.active, undefined);
  assert.equal(h.updates[0].data.lastResult, 'No slots available');
});

test('D3: an error raised BEFORE the reserve request was sent leaves the watcher active', async () => {
  for (const msg of ['login failed', 'Availability check 503']) {
    const h = harness(async () => { throw new ReserveNotSentError(msg); });
    await runWatcherCycle(h.deps);
    assert.equal(h.updates.length, 1);
    assert.notEqual(h.updates[0].data.active, false, 'not deactivated');
    assert.match(String(h.updates[0].data.lastResult), new RegExp(msg));
    assert.doesNotMatch(String(h.updates[0].data.lastResult), /check BFMR before re-enabling/);
  }
});

test('D3: an error after the request was (or may have been) sent still deactivates', async () => {
  const h = harness(async () => { throw new Error('Reserve POST 504: timeout'); });
  await runWatcherCycle(h.deps);
  assert.equal(h.updates[0].data.active, false);
  assert.match(String(h.updates[0].data.lastResult), /check BFMR/);
});
