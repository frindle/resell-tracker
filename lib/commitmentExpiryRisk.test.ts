import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commitmentRisk, commitmentRisks, bfmrRiskInput, parseRiskWindow, riskDigestLine, riskText, riskPushLines, riskPushLinesFitting, parseDeadline,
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

test('BuyingGroup: fulfilled is a subset of the linked units, not added to them', () => {
  // 4 committed, 2 received from order A (2 units, tracked), order B (2 units) untracked: 2 still needed.
  const r = commitmentRisk(bg({ fulfilled: 2, linked: [link(10, 2, true), link(11, 2, false)] }), NOW)!;
  assert.equal(r.unitsNeeded, 2);
  assert.equal(r.cause, 'ordered_not_shipped');
  // Fulfilled 1 inside 3 tracked linked units: 1 unit never ordered.
  const r2 = commitmentRisk(bg({ fulfilled: 1, linked: [link(10, 3, true)] }), NOW)!;
  assert.equal(r2.unitsNeeded, 1);
  assert.equal(r2.cause, 'not_ordered');
  // Everything covered by tracked linked units.
  assert.equal(commitmentRisk(bg({ fulfilled: 1, linked: [link(10, 4, true)] }), NOW), null);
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

test('past deadlines only flag within the window; older ones are dropped', () => {
  assert.equal(commitmentRisk(bg({ deadline: day('2026-11-04') }), NOW), null); // 30d past
  assert.equal(commitmentRisk(bg({ deadline: day('2025-10-30') }), NOW), null); // ~400d past
  assert.equal(commitmentRisk(sky({ deadline: day('2025-10-30') }), NOW), null);
  assert.equal(commitmentRisk(bg({ deadline: day('2026-12-03') }), NOW)?.daysLeft, -1);
  assert.equal(commitmentRisk(bg({ deadline: day('2026-12-01') }), NOW)?.daysLeft, -3);
  assert.equal(commitmentRisk(bg({ deadline: day('2026-11-30') }), NOW), null); // 4d past, window 3
  // N=0: only items due today.
  assert.equal(commitmentRisk(bg({ deadline: day('2026-12-04') }), NOW, 0)?.daysLeft, 0);
  assert.equal(commitmentRisk(bg({ deadline: day('2026-12-03') }), NOW, 0), null);
  assert.equal(commitmentRisk(bg({ deadline: day('2026-12-05') }), NOW, 0), null);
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
  const r = commitmentRisk(bfmr({ linked: [link(30, 2, false)], trackingDeadline: new Date('2026-12-03T07:59:59Z') })!, NOW)!;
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
  assert.match(push[5], /\+3 more/);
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

test('BFMR: deadline status is closed and not flagged', () => {
  assert.equal(commitmentRisk(bfmr({ status: 'deadline' })!, NOW), null);
});

test('BFMR: tracking submitted, or purchased / with an order id, is not "not ordered yet"', () => {
  assert.equal(bfmr({ trackingSubmitted: true }), null);
  const p = commitmentRisk(bfmr({ status: 'purchased' })!, NOW)!;
  assert.equal(p.cause, 'tracking_not_submitted');
  assert.equal(p.deadlineKind, 'tracking');
  assert.equal(p.unitsNeeded, 2);
  const o = commitmentRisk(bfmr({ bfmrOrderId: 'ORD-TEST-1' })!, NOW)!;
  assert.equal(o.cause, 'tracking_not_submitted');
  assert.equal(o.deadlineKind, 'tracking');
  assert.equal(bfmr({ status: 'purchased', trackingDeadline: null }), null);
  assert.equal(bfmr({ status: 'purchased', trackingSubmitted: true }), null);
  // A blank order id does not count as ordered.
  assert.equal(commitmentRisk(bfmr({ bfmrOrderId: ' ' })!, NOW)!.cause, 'not_ordered');
});

test('BFMR deadline fields: numbers are not guessed at', () => {
  assert.equal(parseDeadline(1796000000), null);
  assert.equal(parseDeadline('2026-12-05T07:59:59Z')?.toISOString(), '2026-12-05T07:59:59.000Z');
});

test('push message: order lines stay, risk lines only while they fit in 1024 characters', () => {
  const many = commitmentRisks(Array.from({ length: 12 }, (_, i) => bg({ id: i + 1, label: 'X'.repeat(80) })), NOW);
  const orderLines = Array.from({ length: 10 }, (_, i) => `Due 2026-12-05: ${'Y'.repeat(60)} ${i}`);
  const used = orderLines.join('\n').length;
  const risk = riskPushLinesFitting(many, 5, 1024, used);
  const msg = [...orderLines, ...risk].join('\n');
  assert.ok(msg.length <= 1024, String(msg.length));
  assert.deepEqual(msg.split('\n').slice(0, 10), orderLines);
  assert.match(risk[risk.length - 1], /^\+\d+ more at-risk commitments$/);
  // Plenty of room: first 5 lines plus the tail for the rest.
  const roomy = riskPushLinesFitting(many, 5, 1024, 0);
  assert.equal(roomy.length, 6);
  assert.equal(roomy[5], '+7 more at-risk commitments');
  // No room at all: nothing, not a bare tail that overflows.
  assert.deepEqual(riskPushLinesFitting(many, 5, 10, 0), []);
  // Few risks: no tail.
  assert.equal(riskPushLinesFitting(many.slice(0, 2), 5, 1024, 0).length, 2);
});

test('BigSky: scans that matched no order plus an on-time linked order cover the commitment', () => {
  const c = sky({ committed: 10, fulfilled: 5, deadline: day('2026-12-06'), linked: [link(30, 5, true, '2026-12-05T00:00:00Z')], filledOrderIds: new Set() });
  assert.equal(commitmentRisk(c, NOW), null);
});

test('BigSky: an order a scan already filled is inside fulfilled and not added again', () => {
  const c = sky({ committed: 10, fulfilled: 5, linked: [link(30, 5, true)], filledOrderIds: new Set([30]) });
  const r = commitmentRisk(c, NOW)!;
  assert.equal(r.unitsNeeded, 5);
  assert.equal(r.cause, 'not_ordered');
});

test('BigSky: linked orders cannot cover more than committed, and an untracked one is only ordered', () => {
  assert.equal(commitmentRisk(sky({ committed: 4, fulfilled: 3, linked: [link(30, 5, true)] }), NOW), null);
  const r = commitmentRisk(sky({ committed: 10, fulfilled: 5, linked: [link(30, 5, false)] }), NOW)!;
  assert.equal(r.cause, 'ordered_not_shipped');
  assert.equal(r.unitsNeeded, 5);
});

test('BuyingGroup: the subset model is unchanged (max, not a sum)', () => {
  // 10 committed, 5 fulfilled, one tracked linked order of 5 units that includes the fulfilled ones: 5 still needed.
  const r = commitmentRisk(bg({ committed: 10, fulfilled: 5, linked: [link(30, 5, true)] }), NOW)!;
  assert.equal(r.unitsNeeded, 5);
  assert.equal(r.cause, 'not_ordered');
});

test('a carrier-delivered order covers whatever its merchant ETA says', () => {
  const late = { ...link(30, 4, true, '2026-12-20T00:00:00Z'), delivered: true };
  assert.equal(commitmentRisk(bg({ linked: [late] }), NOW), null);
  assert.equal(commitmentRisk(bg({ linked: [{ ...late, delivered: false }] }), NOW)!.cause, 'shipped_late');
});

test('BFMR: a shipment submitted for part of the quantity leaves the rest flagged', () => {
  const row = { id: 1, label: 'Item', status: 'reserved', qty: 3, trackingSubmitted: false, submittedQty: 1, trackingDeadline: day('2026-12-05'), orderDeadline: day('2026-12-05'), linked: [] };
  const r = commitmentRisk(bfmrRiskInput(row)!, NOW)!;
  assert.equal(r.unitsNeeded, 2);
  assert.equal(bfmrRiskInput({ ...row, submittedQty: 3 }), null);
  assert.equal(bfmrRiskInput({ ...row, trackingSubmitted: true }), null);
});

test('BFMR: the linked-order branch carries ordered through', () => {
  const row = { id: 1, label: 'Item', status: 'purchased', qty: 3, trackingSubmitted: false, trackingDeadline: day('2026-12-05'), orderDeadline: null, linked: [link(40, 1, true)] };
  assert.equal(bfmrRiskInput(row)!.ordered, true);
  const r = commitmentRisk(bfmrRiskInput(row)!, NOW)!;
  assert.equal(r.cause, 'tracking_not_submitted');
  assert.equal(bfmrRiskInput({ ...row, status: 'reserved' })!.ordered, false);
});

test('window of 0 days flags only items due today, nothing past', () => {
  assert.ok(commitmentRisk(bg({ deadline: day('2026-12-04') }), NOW, 0));
  assert.equal(commitmentRisk(bg({ deadline: day('2026-12-05') }), NOW, 0), null);
  assert.equal(commitmentRisk(bg({ deadline: day('2026-12-03') }), NOW, 0), null);
});

test('BFMR: a shipped reservation with no tracking and no order id is not "not ordered yet"', () => {
  const r = commitmentRisk(bfmr({ status: 'shipped' })!, NOW)!;
  assert.notEqual(r.cause, 'not_ordered');
  assert.equal(r.deadlineKind, 'tracking');
});
