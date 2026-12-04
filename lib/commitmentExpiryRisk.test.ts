import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commitmentRisk, commitmentRisks, bfmrRiskInput, parseRiskWindow, riskDigestLine, riskText, riskPushLines,
  type RiskInput, type RiskLinkedOrder,
} from './commitmentExpiryRisk.ts';
import { buildDigestLines } from './digestLines.ts';

// Made-up data only.
const NOW = new Date('2026-12-04T20:00:00Z'); // 12:00 Pacific, 2026-12-04
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const link = (orderId: number, units: number, hasTracking: boolean, etaEnd?: string): RiskLinkedOrder => ({ orderId, units, hasTracking, etaEnd: etaEnd ? new Date(etaEnd) : null });
const bg = (o: Partial<RiskInput> = {}): RiskInput => ({
  group: 'buyinggroup', id: 1, label: 'Test Console', status: 'ACTIVE', committed: 4, fulfilled: 0,
  deadline: day('2026-12-06'), deadlineKind: 'expiry', linked: [], ...o,
});
const sky = (o: Partial<RiskInput> = {}): RiskInput => bg({ group: 'bigsky', status: 'UNFULFILLED', ...o });

test('BuyingGroup: not ordered yet', () => {
  const r = commitmentRisk(bg(), NOW)!;
  assert.equal(r.cause, 'not_ordered');
  assert.equal(r.unitsNeeded, 4);
  assert.equal(r.daysLeft, 2);
  assert.equal(r.overdue, false);
});

test('BuyingGroup: partly ordered still counts the gap as not ordered', () => {
  const r = commitmentRisk(bg({ linked: [link(10, 1, false)] }), NOW)!;
  assert.equal(r.cause, 'not_ordered');
  assert.equal(r.unitsNeeded, 4);
});

test('BuyingGroup: ordered, not shipped', () => {
  const r = commitmentRisk(bg({ linked: [link(10, 2, false), link(11, 2, true)] }), NOW)!;
  assert.equal(r.cause, 'ordered_not_shipped');
  assert.equal(r.unitsNeeded, 2);
});

test('BuyingGroup: fulfilled units and tracked linked units are both subtracted', () => {
  assert.equal(commitmentRisk(bg({ fulfilled: 1, linked: [link(10, 3, true)] }), NOW), null);
  const r = commitmentRisk(bg({ fulfilled: 1, linked: [link(10, 2, true), link(11, 1, false)] }), NOW)!;
  assert.equal(r.unitsNeeded, 1);
  assert.equal(r.cause, 'ordered_not_shipped');
});

test('BuyingGroup: shipped but the stored ETA is after the deadline', () => {
  const r = commitmentRisk(bg({ linked: [link(10, 4, true, '2026-12-09T08:00:00Z')] }), NOW)!;
  assert.equal(r.cause, 'shipped_late');
  assert.equal(r.unitsNeeded, 4);
  // An ETA on or before the deadline day is fine, and so is no ETA at all.
  assert.equal(commitmentRisk(bg({ linked: [link(10, 4, true, '2026-12-06T20:00:00Z')] }), NOW), null);
  assert.equal(commitmentRisk(bg({ linked: [link(10, 4, true)] }), NOW), null);
});

test('deadline already passed while still open', () => {
  const r = commitmentRisk(bg({ deadline: day('2026-12-02') }), NOW)!;
  assert.equal(r.overdue, true);
  assert.equal(r.daysLeft, -2);
  assert.match(riskText(r), /^Past deadline 2d ago: not ordered yet \(4 units\)$/);
});

test('BuyingGroup: the expiry day is open through the whole day', () => {
  const r = commitmentRisk(bg({ deadline: day('2026-12-04') }), NOW)!;
  assert.equal(r.daysLeft, 0);
  assert.equal(r.overdue, false);
});

test('outside the window is not flagged; the window is a setting', () => {
  assert.equal(commitmentRisk(bg({ deadline: day('2026-12-08') }), NOW), null);
  assert.equal(commitmentRisk(bg({ deadline: day('2026-12-08') }), NOW, 5)?.daysLeft, 4);
  assert.equal(parseRiskWindow(undefined), 3);
  assert.equal(parseRiskWindow('7'), 7);
  assert.equal(parseRiskWindow('-1'), 3);
  assert.equal(parseRiskWindow('abc'), 3);
  assert.equal(parseRiskWindow('99'), 3);
});

test('skips fulfilled, expired, cancelled and no-deadline rows (BuyingGroup)', () => {
  for (const status of ['FULFILLED', 'EXPIRED', 'CANCELLED', 'COMPLETED']) assert.equal(commitmentRisk(bg({ status }), NOW), null, status);
  assert.ok(commitmentRisk(bg({ status: 'PARTIALLY FULFILLED' }), NOW));
  assert.equal(commitmentRisk(bg({ deadline: null }), NOW), null);
  assert.equal(commitmentRisk(bg({ fulfilled: 4 }), NOW), null);
});

test('BigSky: each cause and the done statuses', () => {
  assert.equal(commitmentRisk(sky(), NOW)!.cause, 'not_ordered');
  assert.equal(commitmentRisk(sky({ linked: [link(20, 4, false)] }), NOW)!.cause, 'ordered_not_shipped');
  assert.equal(commitmentRisk(sky({ linked: [link(20, 4, true, '2026-12-10T00:00:00Z')] }), NOW)!.cause, 'shipped_late');
  assert.equal(commitmentRisk(sky({ linked: [link(20, 4, true)] }), NOW), null);
  assert.equal(commitmentRisk(sky({ status: 'FULFILLED' }), NOW), null);
  assert.equal(commitmentRisk(sky({ status: 'EXCEEDED' }), NOW), null);
  assert.equal(commitmentRisk(sky({ deadline: day('2026-12-01') }), NOW)!.overdue, true);
});

const bfmr = (o: Partial<Parameters<typeof bfmrRiskInput>[0]> = {}) => bfmrRiskInput({
  id: 7, label: 'Test Headphones', status: 'reserved', qty: 2, trackingSubmitted: false,
  trackingDeadline: new Date('2026-12-06T07:59:59Z'), orderDeadline: new Date('2026-12-05T07:59:59Z'), linked: [], ...o,
});

test('BFMR: no order linked uses the order deadline', () => {
  const r = commitmentRisk(bfmr()!, NOW)!;
  assert.equal(r.cause, 'not_ordered');
  assert.equal(r.deadlineKind, 'order');
  assert.equal(r.deadlineDay, '2026-12-04');
  assert.equal(r.unitsNeeded, 2);
});

test('BFMR: linked order without tracking uses the tracking deadline', () => {
  const r = commitmentRisk(bfmr({ linked: [link(30, 2, false)] })!, NOW)!;
  assert.equal(r.cause, 'ordered_not_shipped');
  assert.equal(r.deadlineKind, 'tracking');
  assert.equal(r.deadlineDay, '2026-12-05');
});

test('BFMR: tracking on the order but not submitted to BFMR yet', () => {
  const r = commitmentRisk(bfmr({ linked: [link(30, 2, true)] })!, NOW)!;
  assert.equal(r.cause, 'tracking_not_submitted');
  assert.equal(r.deadlineKind, 'tracking');
});

test('BFMR: tracking submitted, or a deadline outside the window, is not flagged', () => {
  assert.equal(bfmr({ linked: [link(30, 2, true)], trackingSubmitted: true }), null);
  assert.equal(commitmentRisk(bfmr({ linked: [link(30, 2, false)], trackingDeadline: new Date('2026-12-20T00:00:00Z') })!, NOW), null);
  assert.equal(bfmr({ linked: [link(30, 2, false)], trackingDeadline: null }), null);
});

test('BFMR: past tracking deadline; done and cancelled statuses are skipped', () => {
  const r = commitmentRisk(bfmr({ linked: [link(30, 2, false)], trackingDeadline: new Date('2026-12-01T07:59:59Z') })!, NOW)!;
  assert.equal(r.overdue, true);
  for (const status of ['paid', 'cancelled', 'closed', 'pkg received', 'processed']) {
    assert.equal(commitmentRisk(bfmr({ status })!, NOW), null, status);
  }
});

test('BFMR: no order deadline falls back to the tracking deadline when nothing is linked', () => {
  const r = commitmentRisk(bfmr({ orderDeadline: null })!, NOW)!;
  assert.equal(r.deadlineKind, 'tracking');
  assert.equal(r.cause, 'not_ordered');
});

test('commitmentRisks sorts the soonest deadline first, past ones on top', () => {
  const list = commitmentRisks([bg({ id: 1, deadline: day('2026-12-06') }), sky({ id: 2, deadline: day('2026-12-02') }), bg({ id: 3, deadline: day('2026-12-05') })], NOW);
  assert.deepEqual(list.map(r => r.id), [2, 3, 1]);
});

test('digest line is counts only, and the push lines are capped', () => {
  const list = commitmentRisks([bg({ id: 1 }), bg({ id: 2, deadline: day('2026-12-02') }), sky({ id: 3 })], NOW);
  assert.equal(riskDigestLine(list), 'ALERT 3 commitments may miss the deadline (BuyingGroup 2, BigSky 1), 1 already past. Open the group commitment pages.');
  assert.equal(riskDigestLine([]), null);
  const many = commitmentRisks(Array.from({ length: 8 }, (_, i) => bg({ id: i + 1 })), NOW);
  const push = riskPushLines(many);
  assert.equal(push.length, 6);
  assert.match(push[5], /and 3 more/);
});

test('the daily digest carries the line as an alert', () => {
  const list = commitmentRisks([bg()], NOW);
  const { lines, needsYou } = buildDigestLines({
    ordersAdded: {}, addedWithoutCard: 0, syncRuns: 0, syncOrdersChanged: 0, cardsSubmitted: 0,
    waitingToShip: 0, pastShipBy: 0, unseenErrors: 0, expiryRisks: list,
  });
  assert.ok(lines.some(l => l.startsWith('ALERT 1 commitment may miss the deadline')));
  assert.equal(needsYou, true);
});
