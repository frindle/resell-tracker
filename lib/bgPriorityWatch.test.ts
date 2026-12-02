import test from 'node:test';
import assert from 'node:assert/strict';
import { bgPayoutTiers } from './bgPayoutTiers.ts';
import { tierEarnedBy, underpaidByDelivery, paymentLate, payoutLateText, unshippedUnits, tierDueSoon, PAYMENT_LATE_DAYS } from './bgPriorityWatch.ts';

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

const base = { tiers: TIERS, carrierDeliveredAt: at('2026-12-03T12:00:00Z'), fulfilledAt: at('2026-12-04T12:00:00Z') };
const afterDays = (n: number) => new Date(base.carrierDeliveredAt.getTime() + n * 86400000);

test('(b) on time and unpaid after the late window: flagged', () => {
  const l = paymentLate({ ...base, paidAts: [null], now: afterDays(PAYMENT_LATE_DAYS) });
  assert.equal(l?.tier.label, 'Priority');
  assert.equal(l?.days, PAYMENT_LATE_DAYS);
  assert.match(payoutLateText('Item', 'CM-1', l!), /delivered 2026-12-03.*Priority.*not paid 14 days/);
});
test('(b) too early, paid, or any unpaid order among paid ones', () => {
  assert.equal(paymentLate({ ...base, paidAts: [null], now: afterDays(PAYMENT_LATE_DAYS - 1) }), null);
  assert.equal(paymentLate({ ...base, paidAts: [at('2026-12-10T00:00:00Z')], now: afterDays(20) }), null);
  assert.notEqual(paymentLate({ ...base, paidAts: [at('2026-12-10T00:00:00Z'), null], now: afterDays(20) }), null);
  assert.equal(paymentLate({ ...base, paidAts: [], now: afterDays(20) }), null);
});
test('(b) delivered late (Base tier), base-only deal, or ancient delivery: not flagged', () => {
  assert.equal(paymentLate({ ...base, carrierDeliveredAt: at('2026-12-10T12:00:00Z'), paidAts: [null], now: at('2026-12-30T00:00:00Z') }), null);
  assert.equal(paymentLate({ ...base, tiers: BASE_ONLY, paidAts: [null], now: afterDays(20) }), null);
  assert.equal(paymentLate({ ...base, paidAts: [null], now: afterDays(400) }), null);
});
test('(b) no carrier date falls back to fulfilledAt', () => {
  const l = paymentLate({ tiers: TIERS, carrierDeliveredAt: null, fulfilledAt: at('2026-12-04T12:00:00Z'), paidAts: [null], now: at('2026-12-20T00:00:00Z') });
  assert.equal(l?.days, 15);
  assert.equal(paymentLate({ tiers: TIERS, carrierDeliveredAt: null, fulfilledAt: null, paidAts: [null], now: at('2026-12-20T00:00:00Z') }), null);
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
