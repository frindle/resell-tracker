import test from 'node:test';
import assert from 'node:assert/strict';
import {
  groupActionLabel, countSummary, qtySummary, httpStatusFromError, groupActionOutcome, groupActionDetailLines,
} from './groupActionLabels.ts';

test('groupActionLabel names known actions and tidies unknown ones', () => {
  assert.equal(groupActionLabel('submit_tracking'), 'Tracking submitted');
  assert.equal(groupActionLabel('cancel_reservation'), 'Reservation cancelled');
  assert.equal(groupActionLabel('some_new_thing'), 'Some new thing');
  assert.equal(groupActionLabel(''), 'Action');
});

test('countSummary and qtySummary build the short fixed text', () => {
  assert.equal(countSummary(1, 'tracking number'), '1 tracking number');
  assert.equal(countSummary(2, 'tracking number'), '2 tracking numbers');
  assert.equal(qtySummary(2, 0), 'qty 2 -> 0');
});

test('httpStatusFromError reads the status our wrappers put in the message', () => {
  assert.equal(httpStatusFromError(new Error('BuyingGroup submit tracking 502: bad gateway')), 502);
  assert.equal(httpStatusFromError(new Error('BuyingGroup API 400: nope')), 400);
  assert.equal(httpStatusFromError(new Error('Reserve POST 500: x')), 500);
  assert.equal(httpStatusFromError(new Error('BigSky cookie not configured')), undefined);
  assert.equal(httpStatusFromError('plain'), undefined);
});

test('groupActionOutcome is ok without an error, error with the status when known', () => {
  assert.deepEqual(groupActionOutcome(), { result: 'ok' });
  assert.deepEqual(groupActionOutcome(new Error('BFMR cancel reservation 403: no')), { result: 'error', status: 403 });
  assert.deepEqual(groupActionOutcome(new Error('timeout')), { result: 'error' });
});

test('groupActionDetailLines lists the values sent and ignores bad JSON', () => {
  const lines = groupActionDetailLines(JSON.stringify({ trackingNumbers: ['T1', 'T2'], qty: 2, note: null, empty: '' }));
  assert.deepEqual(lines, ['trackingNumbers: T1, T2', 'qty: 2']);
  assert.deepEqual(groupActionDetailLines('{broken'), []);
  assert.deepEqual(groupActionDetailLines(null), []);
  assert.deepEqual(groupActionDetailLines('[1]'), []);
});
