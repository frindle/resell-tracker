import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bfmrTrackingDeadline, deadlineRefresh, withDeadlineEdit, deadlineSavePlan, bgLive, bigskyLive, deadlineDayStr, deadlineLine, deadlineToFill, deadlinePassed, overdueCutoff, deadlineDaysLeft, deadlineToday } from './deliveryDeadline.ts';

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

test('overdue is judged on the calendar day in Los Angeles, not at 00:00 UTC', () => {
  const dl = D('2026-12-09');
  const at = (s: string) => Date.parse(s);
  // Dec 9 23:30 PST = Dec 10 07:30 UTC: still due today, not overdue.
  assert.equal(deadlinePassed(dl, at('2026-12-10T07:30:00Z')), false);
  assert.equal(deadlineDaysLeft(dl, at('2026-12-10T07:30:00Z')), 0);
  // 4pm PST on the day (00:00 UTC next day): the old UTC rule flipped here.
  assert.equal(deadlinePassed(dl, at('2026-12-10T00:30:00Z')), false);
  // Dec 10 00:30 PST = Dec 10 08:30 UTC: overdue.
  assert.equal(deadlinePassed(dl, at('2026-12-10T08:30:00Z')), true);
  assert.equal(deadlineDaysLeft(dl, at('2026-12-10T08:30:00Z')), -1);
  assert.equal(deadlinePassed('garbage', at('2026-12-10T08:30:00Z')), false);
  assert.equal(deadlineDaysLeft('garbage', at('2026-12-10T08:30:00Z')), null);
  // Cutoff for a database filter: today's Los Angeles day; a deadline strictly before it is overdue.
  assert.equal(overdueCutoff(new Date('2026-12-10T07:30:00Z')).toISOString(), '2026-12-09T00:00:00.000Z');
  assert.equal(overdueCutoff(new Date('2026-12-10T08:30:00Z')).toISOString(), '2026-12-10T00:00:00.000Z');
});

test('daylight-saving boundaries: the day is still the Los Angeles calendar day', () => {
  // Spring forward Mar 8 2026 (02:00 PST -> PDT): 23:30 PDT on Mar 8 = Mar 9 06:30 UTC.
  assert.equal(deadlinePassed(D('2026-03-08'), Date.parse('2026-03-09T06:30:00Z')), false);
  assert.equal(deadlinePassed(D('2026-03-08'), Date.parse('2026-03-09T07:30:00Z')), true); // 00:30 PDT Mar 9
  // Fall back Nov 1 2026 (02:00 PDT -> PST): 23:30 PST on Nov 1 = Nov 2 07:30 UTC.
  assert.equal(deadlinePassed(D('2026-11-01'), Date.parse('2026-11-02T07:30:00Z')), false);
  assert.equal(deadlinePassed(D('2026-11-01'), Date.parse('2026-11-02T08:30:00Z')), true); // 00:30 PST Nov 2
  assert.equal(deadlineToday(Date.parse('2026-11-01T08:30:00Z')).toISOString(), '2026-11-01T00:00:00.000Z');
});

test('refresh: a deadline no live link gives is replaced by the earliest live one, or cleared', () => {
  assert.deepEqual(deadlineRefresh(D('2026-01-05'), { bg: [D('2026-01-20')] }, false, true), D('2026-01-20'));
  assert.equal(deadlineRefresh(D('2026-01-05'), { bg: [] }, false, true), null);
  assert.equal(deadlineRefresh(D('2026-01-20'), { bg: [D('2026-01-20')] }, false, true), undefined);
  assert.equal(deadlineRefresh(null, { bg: [] }, false, false), undefined);
});

test('refresh: a refresh-set deadline always equals the soonest live link, even while an older link still gives its day', () => {
  // Stored Dec 20 (set by refresh); a Dec 12 link is added while the Dec 20 link stays.
  assert.deepEqual(deadlineRefresh(D('2026-12-20'), { bg: [D('2026-12-20'), D('2026-12-12')] }, false, true), D('2026-12-12'));
  // Stored Dec 12; the Dec 12 link goes away.
  assert.deepEqual(deadlineRefresh(D('2026-12-12'), { bg: [D('2026-12-20')] }, false, true), D('2026-12-20'));
  assert.equal(deadlineRefresh(D('2026-12-12'), { bg: [D('2026-12-12'), D('2026-12-20')] }, false, true), undefined);
  // Not set by refresh: never touched.
  assert.equal(deadlineRefresh(D('2026-12-20'), { bg: [D('2026-12-12')] }, false, false), undefined);
});

test('refresh: a user-edited deadline is never touched', () => {
  assert.equal(deadlineRefresh(D('2026-03-30'), { bg: [D('2026-01-20')] }, true, true), undefined);
  assert.equal(deadlineRefresh(D('2026-03-30'), {}, true, true), undefined);
});

test('a form save that changes the deadline marks it as the user\'s; one that leaves it does not', () => {
  assert.deepEqual(withDeadlineEdit([], null, D('2026-03-30')), ['deliveryDeadline']);
  assert.deepEqual(withDeadlineEdit(['memberReward'], D('2026-01-05'), null), ['memberReward', 'deliveryDeadline']);
  assert.deepEqual(withDeadlineEdit(['memberReward'], D('2026-01-05'), D('2026-01-05')), ['memberReward']);
});

test('form save: a body without the key, or with the stored day, leaves the deadline and the field list alone', () => {
  const stored = D('2026-03-30');
  for (const body of [{}, { deliveryDeadline: '2026-03-30' }, { deliveryDeadline: '2026-03-30T00:00:00.000Z' }, { deliveryDeadline: 'junk' }]) {
    const p = deadlineSavePlan(['memberReward'], stored, body);
    assert.equal(p.write, false);
    assert.deepEqual(p.fields, ['memberReward']);
  }
  // A blank form field for a deadline a link filled in after the form opened: sent as '' only by an old client; the stored value is a day, so it would clear. A current form omits the key.
  assert.equal(deadlineSavePlan([], null, { deliveryDeadline: '' }).write, false);
});

test('form save: a new value is written and recorded; clearing a stored one is an edit too', () => {
  const p = deadlineSavePlan(['memberReward'], D('2026-03-30'), { deliveryDeadline: '2026-04-02' });
  assert.deepEqual([p.write, p.value?.toISOString(), p.fields], [true, '2026-04-02T00:00:00.000Z', ['memberReward', 'deliveryDeadline']]);
  const c = deadlineSavePlan([], D('2026-03-30'), { deliveryDeadline: '' });
  assert.deepEqual([c.write, c.value, c.fields], [true, null, ['deliveryDeadline']]);
  assert.deepEqual(deadlineSavePlan(['deliveryDeadline'], null, { deliveryDeadline: '2026-04-02' }).fields, ['deliveryDeadline']);
});

test('dead link statuses: BG voided / expired, BigSky cancelled / expired / closed give no deadline', () => {
  assert.deepEqual(['ACTIVE', 'VOIDED', 'EXPIRED', 'expired'].map(bgLive), [true, false, false, false]);
  assert.deepEqual(['UNFULFILLED', 'FULFILLED', 'EXCEEDED', 'CANCELLED', 'Expired', 'closed'].map(bigskyLive), [true, true, true, false, false, false]);
});

test('refresh: a deadline refresh did not set (typed, imported, legacy) is never changed or cleared; a blank one is filled', () => {
  assert.equal(deadlineRefresh(D('2026-12-10'), { bg: [D('2026-12-20')] }, false, false), undefined);
  assert.equal(deadlineRefresh(D('2026-12-10'), { bg: [] }, false, false), undefined);
  assert.deepEqual(deadlineRefresh(null, { bg: [D('2026-12-20')] }, false, false), D('2026-12-20'));
});

test('the day shown for a stored deadline is its calendar day, in any server zone (TZ=America/Los_Angeles in CI)', () => {
  assert.equal(deadlineDayStr(D('2026-12-09')), '2026-12-09');
  assert.equal(deadlineDayStr(D('2027-01-01')), '2027-01-01');
  // The old local read of the same instant, to prove the zone matters here.
  assert.notEqual(new Date(D('2026-12-09')).getDate(), 9);
});

test('the reminder lines show the stored day (Dec 9 stays Dec 9), overdue or not', () => {
  assert.equal(deadlineLine('Acme Kettle', D('2026-12-09'), false), 'Due 2026-12-09: Acme Kettle');
  assert.equal(deadlineLine('Acme Kettle', D('2026-12-09'), true), 'OVERDUE: Acme Kettle (was due 2026-12-09)');
});
