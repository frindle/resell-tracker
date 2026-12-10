import test from 'node:test';
import assert from 'node:assert/strict';

import { isFullPullScope } from './bfmrSyncScope.ts';
import { submitTrackingGate } from './bfmrLinkSubmission.ts';
import {
  isDeadReservationStatus,
  reservationSubmitBlock,
  ghostReservedRowIds,
  orderNumberPushState,
  reservationConfirmed,
  reservationVerdict,
  confirmReservation,
  planGhostResolution,
  activeReserveIds,
  activeListGrew,
  reservationSubmitPreflight,
  pendingUnconfirmedItemIds,
  UNCONFIRMED_RESERVE_KEY_PREFIX,
  watcherNotReservedUpdate,
  reserveResultView,
  deadReservationLabel,
  ORDER_NUMBER_STATE_LABEL,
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
  assert.equal(orderNumberPushState('111-2223334-5556667', { status: 'reserved', bfmrOrderId: '999-8887776-6665554' }), 'different_order_number');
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

// ---- Fix round 1 ----

const GH = (id: number, lineKey: string, reserveId: string | null = lineKey.split('|')[0]) =>
  ({ id, lineKey, reserveId, status: 'reserved', purchaseId: null, shipmentId: null });

test('A1: a ghost row still in the active-reservation list is NOT marked not_reserved', () => {
  const plan = planGhostResolution([GH(1, 'R9001||'), GH(2, 'R9002||')], new Map(), new Set(['R9001']));
  assert.deepEqual(plan.notReserved, [2]);
  assert.deepEqual(plan.terminal, []);
});

test('A1: a ghost BFMR reports cancelled / set_aside gets that status, not not_reserved', () => {
  const terminal = new Map([['R9001', 'cancelled'], ['R9002', 'set_aside']]);
  const plan = planGhostResolution([GH(1, 'R9001||'), GH(2, 'R9002||'), GH(3, 'R9003||')], terminal, new Set());
  assert.deepEqual(plan.terminal, [{ id: 1, status: 'cancelled' }, { id: 2, status: 'set_aside' }]);
  assert.deepEqual(plan.notReserved, [3]);
});

test('A1: active list unavailable marks nothing; rows without a reserve id are left alone', () => {
  assert.deepEqual(planGhostResolution([GH(1, 'R9001||')], new Map(), null), { terminal: [], notReserved: [] });
  assert.deepEqual(planGhostResolution([GH(1, '', null)], new Map(), new Set()), { terminal: [], notReserved: [] });
  assert.deepEqual([...(activeReserveIds([{ reserve_id: 'R9001' }, { reserve_id: 5 }, null, {}]) as Set<string>)].sort(), ['5', 'R9001']);
});

test('A1: the fullPull gate - only open/all pulls may judge a row missing', () => {
  assert.equal(isFullPullScope('open'), true);
  assert.equal(isFullPullScope('all'), true);
  assert.equal(isFullPullScope('pending'), false);
});

test('A2: an unconfirmed reserve deactivates the watcher with a check-BFMR reason', () => {
  const u = watcherNotReservedUpdate({ unconfirmed: true });
  assert.equal(u.active, false);
  assert.match(u.lastResult, /check BFMR/);
  const none = watcherNotReservedUpdate({});
  assert.equal('active' in none, false);
  assert.match(none.lastResult, /No slots/);
});

test('A2: confirm loop - confirmed on a later look, unconfirmed when never dropped, unknown when never read', async () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); };
  const before = { max_can_reserve: 3 };
  let n = 0;
  const lagging = await confirmReservation({ before, qty: 2, sleep, readItem: async () => (++n < 3 ? { max_can_reserve: 3 } : { max_can_reserve: 1 }) });
  assert.equal(lagging, 'confirmed');
  assert.equal(n, 3);
  assert.deepEqual(sleeps, [1500, 1500, 1500]);
  let m = 0;
  const never = await confirmReservation({ before, qty: 2, sleep, readItem: async () => { m++; return { max_can_reserve: 3 }; } });
  assert.equal(never, 'unconfirmed');
  assert.equal(m, 3);
  assert.equal(await confirmReservation({ before, qty: 2, sleep, readItem: async () => null }), 'unknown');
  assert.equal(await confirmReservation({ before, qty: 2, sleep, readItem: async () => { throw new Error('x'); } }), 'unknown');
});

test('A3: remaining_reservations (deal-wide, moved by other users) is not evidence', () => {
  const before = { max_can_reserve: 3, remaining_reservations: 10 };
  assert.equal(reservationConfirmed(before, { max_can_reserve: 3, remaining_reservations: 5 }, 3), false);
});

test('A3: max_can_reserve clause - confirmed only when it dropped by the qty asked', () => {
  const before = { max_can_reserve: 3 };
  assert.equal(reservationVerdict(before, { max_can_reserve: 0 }, 3), 'confirmed');
  assert.equal(reservationVerdict(before, { max_can_reserve: 1 }, 3), 'unconfirmed');
  assert.equal(reservationVerdict({}, { max_can_reserve: 1 }, 1), 'unconfirmed');
});

test('A3: partial drop - a drop of at least qty (>= 1) is kept as confirmed', () => {
  assert.equal(reservationVerdict({ max_can_reserve: 3 }, { max_can_reserve: 2 }, 1), 'confirmed');
  assert.equal(reservationVerdict({ max_can_reserve: 3 }, { max_can_reserve: 1 }, 1), 'confirmed');
  assert.equal(reservationVerdict({ max_can_reserve: 3 }, { max_can_reserve: 2 }, 2), 'unconfirmed');
});

test('A3: the active-reservation list growing confirms a reserve', () => {
  assert.equal(activeListGrew([{ reserve_id: 'R9001' }], [{ reserve_id: 'R9001' }, { reserve_id: 'R9002', item_id: 9001 }], 9001), true);
  assert.equal(activeListGrew([{ reserve_id: 'R9001' }], [{ reserve_id: 'R9001' }], 9001), false);
});

test('B4: numeric strings count; an absent item is unknown, not an unconfirmed failure', () => {
  assert.equal(reservationVerdict({ max_can_reserve: '3' }, { max_can_reserve: '1' }, 2), 'confirmed');
  assert.equal(reservationVerdict({ max_can_reserve: 3 }, null, 2), 'unknown');
  assert.equal(reservationVerdict({ max_can_reserve: 'x' }, { max_can_reserve: 0 }, 1), 'unconfirmed');
});

test('B3: an unconfirmed reserve reads "not confirmed", never "try again"', () => {
  const v = reserveResultView({ reserved: false, available: true, unconfirmed: true });
  assert.equal(v.kind, 'unconfirmed');
  assert.match(v.message, /has not confirmed it — sync or check BFMR before retrying/);
  assert.equal(reserveResultView({ reserved: false, available: true }).kind, 'failed');
  assert.equal(reserveResultView({ reserved: true, available: true }).kind, 'reserved');
  assert.equal(reserveResultView({ reserved: false, available: false }).kind, 'none');
});

const ON = '111-2223334-5556667';

test('B1: Retry only for reserved/purchased with an empty bfmrOrderId; paid etc. are not pushable', () => {
  assert.equal(orderNumberPushState(ON, { status: 'reserved', bfmrOrderId: null }), 'not_sent');
  assert.equal(orderNumberPushState(ON, { status: 'purchased', bfmrOrderId: '' }), 'not_sent');
  for (const s of ['paid', 'shipped', 'processed', 'pkg received']) {
    assert.equal(orderNumberPushState(ON, { status: s, bfmrOrderId: null }), 'not_pushable', s);
  }
});

test('B1: a different 7+ digit order number on BFMR is its own state with a label', () => {
  assert.equal(orderNumberPushState(ON, { status: 'paid', bfmrOrderId: '999-8887776-6665554' }), 'different_order_number');
  assert.equal(orderNumberPushState(ON, { status: 'purchased', bfmrOrderId: '999-8887776-6665554' }), 'different_order_number');
  assert.equal(ORDER_NUMBER_STATE_LABEL.different_order_number, 'BFMR has a different order number');
});

test('B2: sent when ANY reservation linked to the same order carries the number', () => {
  const bare = { status: 'reserved', bfmrOrderId: null };
  const pushed = { status: 'purchased', bfmrOrderId: ON };
  assert.equal(orderNumberPushState(ON, bare, [pushed]), 'sent');
  assert.equal(orderNumberPushState(ON, bare, [{ status: 'purchased', bfmrOrderId: null }]), 'not_sent');
});

test('A6: not_reserved is dead for the push state', () => {
  assert.equal(orderNumberPushState(ON, { status: 'not_reserved', bfmrOrderId: null }), 'dead');
  assert.equal(isDeadReservationStatus('not_reserved'), true);
});

test('B5: set_aside is dead; returned is not labelled Cancelled; each status has its own message', () => {
  assert.equal(isDeadReservationStatus('set_aside'), true);
  assert.equal(deadReservationLabel('returned'), 'Returned on BFMR');
  assert.equal(deadReservationLabel('set_aside'), 'Set aside on BFMR');
  assert.equal(deadReservationLabel('cancelled'), 'Cancelled on BFMR');
  assert.equal(deadReservationLabel('paid'), null);
  assert.doesNotMatch(reservationSubmitBlock('returned') ?? '', /Cancelled/);
  assert.match(reservationSubmitBlock('set_aside') ?? '', /Set aside/);
});

test('submit 409: every terminal status and not_reserved is refused before any BFMR call', () => {
  for (const s of ['cancelled', 'closed', 'returned', 'return', 'set_aside', 'not_reserved']) {
    assert.ok(reservationSubmitBlock(s), s);
    const gate = submitTrackingGate({ bfmrOrderId: ON, myTrackerId: 1, reserveId: 'R9001', purchaseId: 'P9001', status: s }, true, { overAllocated: false });
    assert.equal(gate.canSubmit, false, s);
  }
  assert.equal(reservationSubmitBlock('paid'), null);
});

test('C2: an active list with no reserve_id on any entry is unknown (null), not an empty set', () => {
  assert.equal(activeReserveIds([{ status: 'x' }, {}]), null);
  assert.deepEqual([...(activeReserveIds([]) as Set<string>)], []);
  assert.deepEqual([...(activeReserveIds([{ reserve_id: 'R9001' }, {}]) as Set<string>)], ['R9001']);
});

test('C2: getActiveReservations returns null when the list key is missing', async () => {
  const { getActiveReservations } = await import('./bfmr.ts');
  const real = globalThis.fetch;
  try {
    for (const [body, want] of [[{}, null], [{ reservation_list: null }, null], [{ reservation_list: [] }, []], [{ reservation_list: [{ reserve_id: 'R9001' }] }, [{ reserve_id: 'R9001' }]]] as const) {
      globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
      assert.deepEqual(await getActiveReservations({ apiKey: 'k', apiSecret: 's' }), want);
    }
  } finally { globalThis.fetch = real; }
});

test('C2: ghost resolution never marks not_reserved when the active ids are unknown', () => {
  const ghost = [{ id: 1, lineKey: 'R9001|1', status: 'reserved', purchaseId: null, shipmentId: null, reserveId: 'R9001' }];
  assert.deepEqual(planGhostResolution(ghost, new Map(), activeReserveIds([{ foo: 1 }])).notReserved, []);
});

test('C4: another item\'s new reservation, or an entry we cannot attribute, is not confirmation', () => {
  const before = [{ reserve_id: 'R9001', item_id: 9001 }];
  assert.equal(activeListGrew(before, [...before, { reserve_id: 'R9002', item_id: 9002 }], 9001), false);
  assert.equal(activeListGrew(before, [...before, { reserve_id: 'R9002' }], 9001), false);
  assert.equal(activeListGrew([], [{ foo: 1 }], 9001), false, 'length fallback is gone');
  assert.equal(activeListGrew([{ foo: 1 }], [{ foo: 1 }, { foo: 2 }], 9001), false);
  assert.equal(activeListGrew(before, [...before, { reserve_id: 'R9002', item_id: '9001' }], 9001), true);
});

test('C3: reserve-request failure view is not "No slots available"', () => {
  const v = reserveResultView({ error: 'Error: Reserve POST 502' });
  assert.equal(v.message, 'Reserve request failed — check BFMR before retrying');
  assert.equal(v.kind, 'unconfirmed');
});

test('C5: an unconfirmed item stays blocked until a sync completes after it', () => {
  const at = new Date('2026-12-01T10:00:00Z');
  const entries = [{ itemId: 9001, at }, { itemId: 9002, at: new Date('2026-11-01T00:00:00Z') }];
  assert.deepEqual(pendingUnconfirmedItemIds(entries, null), [9001, 9002]);
  assert.deepEqual(pendingUnconfirmedItemIds(entries, new Date('2026-11-15T00:00:00Z')), [9001]);
  assert.deepEqual(pendingUnconfirmedItemIds(entries, new Date('2026-12-01T10:00:01Z')), []);
  assert.equal(UNCONFIRMED_RESERVE_KEY_PREFIX, 'bfmr_unconfirmed_reserve:');
});

test('S1: submit preflight answers 409 for a dead reservation and for one with no order number', () => {
  const dead = reservationSubmitPreflight({ status: 'not_reserved', bfmrOrderId: '1000001' });
  assert.equal(dead?.status, 409);
  assert.match(dead?.error ?? '', /not reserved/);
  const cancelled = reservationSubmitPreflight({ status: 'cancelled', bfmrOrderId: '1000001' });
  assert.equal(cancelled?.status, 409);
  const none = reservationSubmitPreflight({ status: 'reserved', bfmrOrderId: null });
  assert.equal(none?.status, 409);
  assert.match(none?.error ?? '', /no order number yet/);
  assert.equal(reservationSubmitPreflight({ status: 'purchased', bfmrOrderId: '1000001' }), null);
});

test('D5: C4 also matches an encoded (base64 of the numeric id) item_id, and stays unconfirmed otherwise', () => {
  const before = [{ reserve_id: 'R9001', item_id: 9001 }];
  const enc = Buffer.from('9042').toString('base64');
  assert.equal(activeListGrew(before, [...before, { reserve_id: 'R9002', item_id: enc }], 9042), true);
  assert.equal(activeListGrew(before, [...before, { reserve_id: 'R9002', item_id: enc }], 9043), false);
  assert.equal(activeListGrew(before, [...before, { reserve_id: 'R9002', item_id: 'G8wLyggjI37dn7CPZdgTXA==' }], 9042), false);
});
