import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bfmrTrackingDeadline, deadlineRefresh, withDeadlineEdit, deadlineToFill, deadlinePassed, overdueCutoff } from './deliveryDeadline.ts';

const D = (s: string) => new Date(`${s}T00:00:00Z`);
const bfmr = (td: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ tracking_deadline: td, order_deadline: 1765600000, ...extra });

test('BG: the commitment expiry day', () => {
  assert.deepEqual(deadlineToFill(null, { bg: [D('2026-12-13')] }), D('2026-12-13'));
});

test('BigSky: the commitment deal expiration', () => {
  assert.deepEqual(deadlineToFill(null, { bigsky: [D('2026-12-20')] }), D('2026-12-20'));
});

test('BFMR: tracking_deadline "MM/DD/YYYY HH:MM:SS" is that calendar day', () => {
  assert.deepEqual(deadlineToFill(null, { bfmrRaw: [bfmr('12/05/2026 23:59:59')] }), D('2026-12-05'));
  assert.deepEqual(bfmrTrackingDeadline(bfmr('01/02/2027 00:00:00')), D('2027-01-02'));
});

test('BFMR: order_deadline (a number) is ignored; a bad or absent tracking_deadline gives nothing', () => {
  assert.equal(bfmrTrackingDeadline(JSON.stringify({ order_deadline: 1765600000 })), null);
  for (const bad of ['', 'soon', '2026-12-05', '13/45/2026 00:00:00', '02/30/2026 00:00:00', 1765600000, null, {}]) {
    assert.equal(bfmrTrackingDeadline(bfmr(bad)), null, JSON.stringify(bad));
  }
  assert.equal(bfmrTrackingDeadline('not json'), null);
  assert.equal(bfmrTrackingDeadline(null), null);
  assert.equal(bfmrTrackingDeadline(undefined), null);
  assert.equal(deadlineToFill(null, { bfmrRaw: [bfmr('nope'), null] }), null);
});

test('several linked commitments: the earliest deadline wins, across groups', () => {
  assert.deepEqual(
    deadlineToFill(null, { bg: [D('2026-12-13'), null], bigsky: [D('2026-12-09')], bfmrRaw: [bfmr('12/20/2026 10:00:00')] }),
    D('2026-12-09'),
  );
  assert.deepEqual(deadlineToFill(null, { bg: [D('2026-12-13')], bfmrRaw: [bfmr('12/01/2026 10:00:00')] }), D('2026-12-01'));
});

test('a deadline already on the order is never overwritten', () => {
  assert.equal(deadlineToFill(D('2026-12-30'), { bg: [D('2026-12-01')] }), null);
});

test('nothing linked or no dates: nothing to fill', () => {
  assert.equal(deadlineToFill(null, {}), null);
  assert.equal(deadlineToFill(null, { bg: [null, undefined], bigsky: [] }), null);
});

test('a deadline day is overdue only once the whole day has passed (BFMR 23:59 is stored as 00:00 UTC)', () => {
  const dl = D('2026-12-09');
  assert.equal(deadlinePassed(dl, Date.parse('2026-12-09T00:00:01Z')), false);
  assert.equal(deadlinePassed(dl, Date.parse('2026-12-09T23:59:00Z')), false);
  assert.equal(deadlinePassed(dl, Date.parse('2026-12-10T00:00:00Z')), true);
  assert.equal(deadlinePassed('garbage', Date.parse('2026-12-10T00:00:00Z')), false);
  assert.equal(overdueCutoff(new Date('2026-12-10T00:00:00Z')).toISOString(), '2026-12-09T00:00:00.000Z');
});

test('refresh: a deadline no live link gives is replaced by the earliest live one, or cleared', () => {
  assert.deepEqual(deadlineRefresh(D('2026-01-05'), { bg: [D('2026-01-20')] }, false), D('2026-01-20'));
  assert.equal(deadlineRefresh(D('2026-01-05'), { bg: [] }, false), null);
  assert.equal(deadlineRefresh(D('2026-01-20'), { bg: [D('2026-01-20')] }, false), undefined);
  assert.equal(deadlineRefresh(null, { bg: [] }, false), undefined);
});

test('refresh: a user-edited deadline is never touched', () => {
  assert.equal(deadlineRefresh(D('2026-03-30'), { bg: [D('2026-01-20')] }, true), undefined);
  assert.equal(deadlineRefresh(D('2026-03-30'), {}, true), undefined);
});

test('a form save that changes the deadline marks it as the user\'s; one that leaves it does not', () => {
  assert.deepEqual(withDeadlineEdit([], null, D('2026-03-30')), ['deliveryDeadline']);
  assert.deepEqual(withDeadlineEdit(['memberReward'], D('2026-01-05'), null), ['memberReward', 'deliveryDeadline']);
  assert.deepEqual(withDeadlineEdit(['memberReward'], D('2026-01-05'), D('2026-01-05')), ['memberReward']);
});
