import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commitmentRisk, commitmentRisks, bfmrRiskInputs, parseRiskWindow, riskDigestLine, riskText, riskPushLines, parseDeadline,
  type RiskInput, type RiskLinkedOrder,
} from './commitmentExpiryRisk.ts';
import { buildDigestLines, lineLooksPrivate } from './digestLines.ts';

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

type BfmrIn = Parameters<typeof bfmrRiskInputs>[0];
/** The single input a plain (not mixed) reservation gives, or null. */
const bfmrRiskInput = (r: BfmrIn) => { const l = bfmrRiskInputs(r); assert.ok(l.length <= 1, 'one input'); return l[0] ?? null; };
const bfmr = (o: Partial<BfmrIn> = {}) => bfmrRiskInput({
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
  assert.equal(riskDigestLine(list), 'ALERT 3 commitments may miss the deadline (BuyingGroup 2, BigSky 1), 1 already past. Not ordered yet, see /buyinggroup/commitments /bigsky (the commitment pages).');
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
  // Reserved with an order linked: the unordered units and the ordered one are judged separately.
  const reserved = bfmrRiskInputs({ ...row, status: 'reserved' });
  assert.deepEqual(reserved.map(i => [i.deadlineKind, i.committed, i.ordered]), [['tracking', 2, false], ['tracking', 1, true]]);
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

// BFMR with both deadlines: units not yet ordered use the order deadline, ordered-but-untracked units the tracking one.
const T = (iso: string) => new Date(`${iso}T07:59:59Z`);
const mixedRow = (o: Partial<BfmrIn> = {}): BfmrIn => ({
  id: 9, label: 'Test Item', status: 'reserved', qty: 3, trackingSubmitted: false,
  trackingDeadline: T('2026-12-14'), orderDeadline: T('2026-12-05'), linked: [], ...o,
});

test('BFMR probe: qty 3, one unit ordered, order deadline tomorrow, tracking in 10 days: flagged on the order deadline', () => {
  const ins = bfmrRiskInputs(mixedRow({ linked: [link(30, 1, false)] }));
  const r = commitmentRisks(ins, NOW);
  assert.equal(r.length, 1);
  assert.equal(r[0].deadlineKind, 'order');
  assert.equal(r[0].cause, 'not_ordered');
  assert.equal(r[0].unitsNeeded, 2);
  // Nothing linked flags the same way.
  assert.equal(commitmentRisks(bfmrRiskInputs(mixedRow()), NOW)[0].deadlineKind, 'order');
});

test('BFMR mixed: ordered units are judged on the tracking deadline, unordered on the order deadline, one row shows once', () => {
  const row = mixedRow({ linked: [link(30, 1, false)], trackingDeadline: T('2026-12-06'), orderDeadline: T('2026-12-07') });
  const ins = bfmrRiskInputs(row);
  assert.deepEqual(ins.map(i => [i.deadlineKind, i.committed]), [['order', 2], ['tracking', 1]]);
  const r = commitmentRisks(ins, NOW);
  assert.equal(r.length, 1);
  assert.equal(r[0].deadlineKind, 'tracking');
  assert.equal(r[0].cause, 'ordered_not_shipped');
  assert.equal(r[0].unitsNeeded, 1);
  // Order deadline far off, tracking near: only the tracking flag. Reverse: only the order flag.
  assert.equal(commitmentRisks(bfmrRiskInputs(mixedRow({ linked: [link(30, 1, true)], orderDeadline: T('2026-12-20'), trackingDeadline: T('2026-12-05') })), NOW)[0].cause, 'tracking_not_submitted');
  assert.equal(commitmentRisks(bfmrRiskInputs(mixedRow({ linked: [link(30, 1, true)], trackingDeadline: T('2026-12-20') })), NOW)[0].deadlineKind, 'order');
  // Fully ordered: the order deadline no longer applies.
  const full = commitmentRisks(bfmrRiskInputs(mixedRow({ linked: [link(30, 3, true)] })), NOW);
  assert.equal(full.length, 0);
});

test('BFMR tracking-only: no order deadline, nothing linked flags on the tracking deadline; linked judged on it too', () => {
  const t = commitmentRisks(bfmrRiskInputs(mixedRow({ orderDeadline: null, trackingDeadline: T('2026-12-05') })), NOW);
  assert.equal(t[0].deadlineKind, 'tracking');
  assert.equal(t[0].cause, 'not_ordered');
  const l = commitmentRisks(bfmrRiskInputs(mixedRow({ orderDeadline: null, trackingDeadline: T('2026-12-05'), linked: [link(30, 1, false)] })), NOW);
  assert.deepEqual(l.map(x => x.unitsNeeded), [3]); // 2 unordered + 1 in transit, same day
});

test('BFMR order-only: a missing tracking deadline does not drop a reservation with unordered units', () => {
  const o = commitmentRisks(bfmrRiskInputs(mixedRow({ trackingDeadline: null, orderDeadline: T('2026-12-05'), linked: [link(30, 1, false)] })), NOW);
  assert.equal(o.length, 1);
  assert.equal(o[0].deadlineKind, 'order');
  assert.equal(o[0].unitsNeeded, 2);
  // Everything ordered and only an order deadline: nothing is outstanding on it.
  assert.deepEqual(bfmrRiskInputs(mixedRow({ trackingDeadline: null, linked: [link(30, 3, false)] })), []);
});

test('BFMR with neither deadline gives no input (the caller counts it)', () => {
  assert.deepEqual(bfmrRiskInputs(mixedRow({ trackingDeadline: null, orderDeadline: null })), []);
  assert.deepEqual(bfmrRiskInputs(mixedRow({ trackingDeadline: null, orderDeadline: null, linked: [link(30, 1, false)] })), []);
});

test('digest line links the at-risk orders as #id, capped at 8, and the group page when nothing is ordered', () => {
  const linked = Array.from({ length: 10 }, (_, i) => link(100 + i, 1, false));
  const l = riskDigestLine(commitmentRisks([bg({ committed: 20, linked })], NOW))!;
  assert.match(l, /Orders #100 #101 #102 #103 #104 #105 #106 #107 \+2 more\./);
  assert.equal(riskDigestLine(commitmentRisks([bfmr()!], NOW))!.includes('/bfmr/reservations'), true);
  assert.equal(lineLooksPrivate(l), false);
});

test('digest line leaves out linked orders that already cover their units (only the missing units are at risk)', () => {
  const r = commitmentRisks([bg({ committed: 6, fulfilled: 4, linked: [link(1, 2, true), link(2, 2, true)] })], NOW);
  assert.equal(r[0].cause, 'not_ordered');
  assert.deepEqual(r[0].orderIds, []);
  const l = riskDigestLine(r)!;
  assert.equal(l.includes('Orders #'), false);
  assert.equal(l.includes('/buyinggroup/commitments'), true);
  // An untracked link still needs shipping: it stays listed next to the covering one.
  assert.deepEqual(commitmentRisks([bg({ committed: 6, fulfilled: 2, linked: [link(1, 2, true), link(3, 2, false)] })], NOW)[0].orderIds, [3]);
});
