import test from 'node:test';
import assert from 'node:assert/strict';
import { bgPayoutTiers } from './bgPayoutTiers.ts';
import { tierEarnedBy, underpaidByDelivery, paymentCheck, disputeText, unshippedUnits, tierDueSoon, unitBreakdown, sortForAction, EXPECTED_PAYOUT_DAYS, DISPUTE_MARGIN_DAYS } from './bgPriorityWatch.ts';

// Synthetic tiered deal: Priority ($11) by the end of Dec 4 Pacific, Base ($2) by the end of Dec 28 Pacific.
const tier = (label: string, commission: string, deliverBy: string) => ({
  label, deliver_by: deliverBy, price: '100.00', commission, is_base: label === 'Base', is_bg_label: false,
});
const TIERS = bgPayoutTiers(JSON.stringify({ payout_tiers: [tier('Base', '2.00', '12-29-2026 07:59:59'), tier('Priority', '11.00', '12-05-2026 07:59:59')] }));
const BASE_ONLY = bgPayoutTiers(JSON.stringify({ payout_tiers: [tier('Base', '2.00', '12-29-2026 07:59:59')] }));
const at = (s: string) => new Date(s);

test('tier earned: carrier delivery wins over a later BG scan', () => {
  assert.equal(tierEarnedBy(TIERS, at('2026-12-04T22:00:00Z'), at('2026-12-07T00:00:00Z'))?.label, 'Priority');
  assert.equal(tierEarnedBy(TIERS, at('2026-12-05T00:10:00Z'), at('2026-12-04T00:00:00Z'))?.label, 'Base');
});
test('tier earned: no carrier date falls back to the fulfilled instant', () => {
  assert.equal(tierEarnedBy(TIERS, null, at('2026-12-04T20:00:00Z'))?.label, 'Priority');
  assert.equal(tierEarnedBy(TIERS, null, at('2026-12-06T20:00:00Z'))?.label, 'Base');
  assert.equal(tierEarnedBy(TIERS, null, null), null);
});

test('(a) carrier on time, BG scanned late, paid Base: flagged as Priority', () => {
  const t = underpaidByDelivery(TIERS, 2, at('2026-12-04T22:00:00Z'), at('2026-12-06T18:00:00Z'));
  assert.equal(t?.label, 'Priority');
});
test('(a) without a carrier date the late scan earned only Base: not flagged', () => {
  assert.equal(underpaidByDelivery(TIERS, 2, null, at('2026-12-06T18:00:00Z')), null);
});
test('(a) paid right, base-only deal, or label commission: not flagged', () => {
  assert.equal(underpaidByDelivery(TIERS, 11, at('2026-12-04T22:00:00Z'), at('2026-12-06T18:00:00Z')), null);
  assert.equal(underpaidByDelivery(BASE_ONLY, 1, at('2026-12-04T22:00:00Z'), at('2026-12-06T18:00:00Z')), null);
  const label = bgPayoutTiers(JSON.stringify({ payout_tiers: [tier('Base', '5.00', '12-29-2026 07:59:59'), tier('Priority', '11.00', '12-05-2026 07:59:59'), tier('10+ BG Label', '3.00', '12-29-2026 07:59:59')] }));
  assert.equal(underpaidByDelivery(label, 3, at('2026-12-04T22:00:00Z'), at('2026-12-06T18:00:00Z')), null);
});

const DAY = 86400000;
const delivered = at('2026-12-03T12:00:00Z');
const fulfilled = at('2026-12-04T12:00:00Z');
const check = (over: Partial<Parameters<typeof paymentCheck>[0]> & { days: number }) =>
  paymentCheck({ tiers: TIERS, commission: 11, units: 4, carrierDeliveredAt: delivered, fulfilledAt: fulfilled, links: [{ quantity: 4, paidAt: null }], now: new Date(delivered.getTime() + over.days * DAY), ...over });

test('dispute date is delivery + expected payout + margin', () => {
  const c = check({ days: 0 })!;
  assert.equal(c.expectedBy.getTime() - delivered.getTime(), EXPECTED_PAYOUT_DAYS * DAY);
  assert.equal(c.disputeOn.getTime() - delivered.getTime(), (EXPECTED_PAYOUT_DAYS + DISPUTE_MARGIN_DAYS) * DAY);
});
test('unpaid: not an issue before the expected day, an issue after it, dispute due on the dispute date', () => {
  assert.equal(check({ days: EXPECTED_PAYOUT_DAYS - 1 })!.issue, false);
  const mid = check({ days: EXPECTED_PAYOUT_DAYS })!;
  assert.deepEqual([mid.state, mid.issue, mid.disputeDue], ['unpaid', true, false]);
  const late = check({ days: EXPECTED_PAYOUT_DAYS + DISPUTE_MARGIN_DAYS })!;
  assert.deepEqual([late.state, late.disputeDue], ['unpaid', true]);
  assert.equal(late.owed, 444); // (100 + 11) x 4
  assert.match(disputeText('Item', 'CM-1', late), /delivered 2026-12-03.*Priority.*not paid it.*dispute: \$444\.00/);
});
test('partly paid: only the units on unpaid orders are owed', () => {
  const c = check({ days: EXPECTED_PAYOUT_DAYS + DISPUTE_MARGIN_DAYS, links: [{ quantity: 3, paidAt: at('2026-12-10T00:00:00Z') }, { quantity: 1, paidAt: null }] })!;
  assert.deepEqual([c.state, c.disputeDue, c.owed], ['unpaid', true, 111]); // (100 + 11) x 1
});
test('paid in full: no issue, no owed', () => {
  const c = check({ days: 30, links: [{ quantity: 4, paidAt: at('2026-12-10T00:00:00Z') }] })!;
  assert.deepEqual([c.state, c.issue, c.disputeDue, c.owed], ['paid', false, false, 0]);
});
test('paid below the tier: owed is the tier difference x units, an issue as soon as BG marks it fulfilled', () => {
  const links = [{ quantity: 4, paidAt: at('2026-12-10T00:00:00Z') }];
  const c = check({ days: 30, commission: 2, links })!;
  assert.deepEqual([c.state, c.issue, c.disputeDue, c.owed], ['below_tier', true, true, 36]); // (11 - 2) x 4
  // BG marked it fulfilled an hour ago: already an issue.
  const fresh = check({ days: 0, commission: 2, links, now: new Date(fulfilled.getTime() + 3600000) })!;
  assert.equal(fresh.issue, true);
});
test('late delivery (Base), base-only deal, unknown delivery, or no linked orders: nothing to check', () => {
  assert.equal(check({ days: 30, carrierDeliveredAt: at('2026-12-10T12:00:00Z'), fulfilledAt: at('2026-12-11T00:00:00Z') }), null);
  assert.equal(check({ days: 30, tiers: BASE_ONLY }), null);
  assert.equal(check({ days: 30, carrierDeliveredAt: null, fulfilledAt: null }), null);
  assert.equal(check({ days: 30, links: [] }), null);
});
test('no carrier date falls back to fulfilledAt; carrier date beats a late scan', () => {
  assert.equal(check({ days: 30, carrierDeliveredAt: null })!.deliveredAt.getTime(), fulfilled.getTime());
  const c = check({ days: 30, carrierDeliveredAt: at('2026-12-04T22:00:00Z'), fulfilledAt: at('2026-12-07T00:00:00Z'), commission: 2, links: [{ quantity: 4, paidAt: at('2026-12-12T00:00:00Z') }] })!;
  assert.deepEqual([c.state, c.tier.label], ['below_tier', 'Priority']);
});

test('unshipped units: only links whose order has no tracking number', () => {
  const o = (trackingNumbers: string | null, quantity: number) => ({ quantity, order: { trackingNumbers } });
  assert.equal(unshippedUnits([o(null, 4), o('', 2), o(' , ', 1), o('1Z999', 3), o('A,B', 5)]), 7);
  assert.equal(unshippedUnits([]), 0);
});
test('tier due within 3 days warns; past or far deadlines do not', () => {
  assert.equal(tierDueSoon(TIERS, at('2026-12-02T12:00:00Z')), true);
  assert.equal(tierDueSoon(TIERS, at('2026-12-06T00:00:00Z')), false);
  assert.equal(tierDueSoon(TIERS, at('2026-11-20T00:00:00Z')), false);
  assert.equal(tierDueSoon([], at('2026-12-02T00:00:00Z')), false);
});

test('unit breakdown: committed, linked, not shipped, in transit, delivered, short', () => {
  const link = (quantity: number, trackingNumbers: string | null, delivered = false) => ({ quantity, order: { trackingNumbers }, delivered });
  const b = unitBreakdown({ count: 10, fulfilled: 0, open: true, links: [link(4, null), link(2, '1Z1'), link(1, '1Z2', true)] });
  assert.deepEqual(b, { committed: 10, linked: 7, delivered: 1, unshipped: 4, inTransit: 2, short: 3 });
  // BG's fulfilled count wins when higher than what the carrier shows; closed commitments are never short.
  const c = unitBreakdown({ count: 5, fulfilled: 5, open: false, links: [link(5, null)] });
  assert.deepEqual(c, { committed: 5, linked: 5, delivered: 5, unshipped: 0, inTransit: 0, short: 0 });
});

test('rows needing action sort first, soonest deadline first, the rest keep order', () => {
  const r = (id: string, needsAction: boolean, actionBy: string | null) => ({ id, needsAction, actionBy });
  const out = sortForAction([r('a', false, null), r('b', true, '2026-12-09T00:00:00Z'), r('c', true, '2026-12-05T00:00:00Z'), r('d', false, null), r('e', true, null)]);
  assert.deepEqual(out.map(x => x.id), ['c', 'b', 'e', 'a', 'd']);
});
