import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBgApiDeadline, trackingFromRecord, trackingDueColumns, shouldRecordEmailDue, trackingDueInfo, orderTrackingDue } from './bgTrackingDue.ts';

test('parseBgApiDeadline reads the stamp as US Pacific', () => {
  assert.equal(parseBgApiDeadline('12-20-2026, 23:59:59')?.toISOString(), '2026-12-21T07:59:59.000Z');
  assert.equal(parseBgApiDeadline('07-04-2026')?.toISOString(), '2026-07-05T06:59:59.000Z'); // date only: end of day
  assert.equal(parseBgApiDeadline('soon'), null);
  assert.equal(parseBgApiDeadline(null), null);
});

test('trackingFromRecord: deadline only when tracking is required', () => {
  const rec = { tracking_linked_required: true, tracking_link_expiry_date: '12-20-2026, 23:59:59', tracking_link_state: 'pending' };
  assert.deepEqual(trackingFromRecord(rec), { dueAt: new Date('2026-12-21T07:59:59Z'), state: 'PENDING' });
  assert.deepEqual(trackingFromRecord({ ...rec, tracking_linked_required: false }), { dueAt: null, state: 'PENDING' });
  assert.deepEqual(trackingFromRecord(null), { dueAt: null, state: null });
});

test('trackingDueColumns: API wins, an email deadline is the fallback and is not cleared by a missing API value', () => {
  const api = { dueAt: new Date('2026-12-21T07:59:59Z'), state: 'PENDING' };
  assert.equal(trackingDueColumns(api, { trackingDueAt: new Date('2026-12-30T00:00:00Z'), trackingDueSource: 'email' }).trackingDueSource, 'api');
  const none = { dueAt: null, state: 'PENDING' };
  const mail = trackingDueColumns(none, { trackingDueAt: new Date('2026-12-30T00:00:00Z'), trackingDueSource: 'email' });
  assert.equal(mail.trackingDueSource, 'email');
  assert.equal(mail.trackingDueAt?.toISOString(), '2026-12-30T00:00:00.000Z');
  assert.deepEqual(trackingDueColumns(none, null), { trackingDueAt: null, trackingDueSource: null, trackingLinkState: 'PENDING' });
});

test('shouldRecordEmailDue: never over an API value', () => {
  assert.equal(shouldRecordEmailDue({ trackingDueSource: 'api' }), false);
  assert.equal(shouldRecordEmailDue({ trackingDueSource: 'email' }), true);
  assert.equal(shouldRecordEmailDue({ trackingDueSource: null }), true);
});

test('trackingDueInfo: urgent within 2 days or past, unless tracking is linked', () => {
  const due = new Date('2026-12-21T07:59:59Z'); // Dec 20 23:59:59 Pacific
  const at = (now: string, extra = {}) => trackingDueInfo({ dueAt: due, now: new Date(now), ...extra })!;
  assert.equal(at('2026-12-10T00:00:00Z').urgent, false);
  assert.equal(at('2026-12-10T00:00:00Z').label, 'Tracking due Dec 20');
  assert.equal(at('2026-12-19T12:00:00Z').urgent, true);
  const late = at('2026-12-22T00:00:00Z');
  assert.equal(late.urgent, true);
  assert.equal(late.label, 'Tracking due Dec 20 · Overdue');
  const done = at('2026-12-22T00:00:00Z', { submitted: true });
  assert.equal(done.urgent, false);
  assert.equal(done.linked, true);
  assert.equal(at('2026-12-19T12:00:00Z', { linkState: 'LINKED' }).urgent, false);
  assert.equal(trackingDueInfo({ dueAt: null }), null);
  assert.equal(trackingDueInfo({ dueAt: 'garbage' }), null);
});

test('orderTrackingDue: earliest open commitment deadline; closed or deadline-less commitments are skipped', () => {
  const now = new Date('2026-12-10T00:00:00Z');
  const c = (due: string | null, status = 'ACTIVE', trackingLinkState: string | null = 'PENDING') => ({ commitment: { trackingDueAt: due, trackingLinkState, status } });
  const info = orderTrackingDue([c('2026-12-30T08:00:00Z'), c('2026-12-15T08:00:00Z'), c('2026-12-11T08:00:00Z', 'CANCELLED'), c(null)], false, now);
  assert.equal(info?.label, 'Tracking due Dec 15');
  assert.equal(orderTrackingDue([c(null), {}], false, now), null);
  assert.equal(orderTrackingDue([c('2026-12-15T08:00:00Z', 'ACTIVE', 'LINKED')], false, now)?.linked, true);
});
