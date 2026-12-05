import test from 'node:test';
import assert from 'node:assert/strict';
import { planTrackingLinks, type TrackCommitment, type TrackOrder } from './bigskyTrackingLinkPlan.ts';

const ful = (quantity: number, trackingNumbers: string[], id = 'f1') => ({ id, quantity, date: '2026-01-01T00:00:00.000Z', scanId: 's', trackingNumbers });
const com = (over: Partial<TrackCommitment> = {}): TrackCommitment => ({
  id: 1, commitmentAmount: 4, dismissed: false, linkedQty: 0, fulfillments: [ful(2, ['1ZTEST0000000001'])], ...over,
});
const ord = (id: number, trackingNumbers: string | null, eligible = true): TrackOrder => ({ id, trackingNumbers, eligible });

test('one order with the scanned tracking links for the fulfillment quantity', () => {
  const r = planTrackingLinks([com()], [ord(10, '1ZTEST0000000001'), ord(11, '1ZTEST0000000002')]);
  assert.deepEqual(r.links, [{ orderId: 10, commitmentId: 1, quantity: 2, existing: 0 }]);
  assert.deepEqual(r.unplaced, []);
});

test('USPS prefix on the order side still matches', () => {
  const r = planTrackingLinks([com({ fulfillments: [ful(1, ['9400100000000000000001'])] })], [ord(10, '4207001299400100000000000000001')]);
  assert.equal(r.links.length, 1);
});

test('two orders carrying the tracking is ambiguous, nothing linked', () => {
  const r = planTrackingLinks([com()], [ord(10, '1ZTEST0000000001'), ord(11, '1ZTEST0000000001')]);
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.unplaced.map(u => [u.orderId, u.reason]), [[10, 'tracking-several'], [11, 'tracking-several']]);
});

test('a scan covering several boxes cannot tie the quantity to one order', () => {
  const r = planTrackingLinks([com({ fulfillments: [ful(2, ['1ZTEST0000000001', '1ZTEST0000000009'])] })], [ord(10, '1ZTEST0000000001')]);
  assert.deepEqual(r.links, []);
  assert.equal(r.unplaced[0].reason, 'tracking-several');
});

test('locked, cancelled or already linked orders are skipped without a flag', () => {
  const r = planTrackingLinks([com()], [ord(10, '1ZTEST0000000001', false)]);
  assert.deepEqual([r.links, r.unplaced], [[], []]);
});

test('a dismissed commitment is never linked again', () => {
  const r = planTrackingLinks([com({ dismissed: true })], [ord(10, '1ZTEST0000000001')]);
  assert.deepEqual([r.links, r.unplaced], [[], []]);
});

test('never past commitmentAmount: reported, not clamped', () => {
  const r = planTrackingLinks([com({ commitmentAmount: 3, linkedQty: 2 })], [ord(10, '1ZTEST0000000001')]);
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.unplaced, [{ orderId: 10, commitmentId: 1, reason: 'tracking-too-many' }]);
});

test('two fulfillments of one order add up; the second order that no longer fits is reported', () => {
  const c = com({ commitmentAmount: 3, fulfillments: [ful(1, ['1ZTEST0000000001'], 'a'), ful(1, ['1ZTEST0000000001'], 'b'), ful(2, ['1ZTEST0000000003'], 'c')] });
  const r = planTrackingLinks([c], [ord(10, '1ZTEST0000000001'), ord(12, '1ZTEST0000000003')]);
  assert.deepEqual(r.links, [{ orderId: 10, commitmentId: 1, quantity: 2, existing: 0 }]);
  assert.deepEqual(r.unplaced, [{ orderId: 12, commitmentId: 1, reason: 'tracking-too-many' }]);
});

test('fulfillments without tracking and orders without tracking link nothing', () => {
  const r = planTrackingLinks([com({ fulfillments: [ful(1, [])] })], [ord(10, null), ord(11, '')]);
  assert.deepEqual([r.links, r.unplaced], [[], []]);
});

test('a later scan of the order\'s other tracking raises its link, and a settled link is not touched', () => {
  const two = [ful(1, ['1ZTEST0000000001'], 'f1'), ful(1, ['1ZTEST0000000002'], 'f2')];
  const o = (q: number): TrackOrder => ({ id: 10, trackingNumbers: '1ZTEST0000000001,1ZTEST0000000002', eligible: true, bigSky: [{ commitmentId: 1, quantity: q, auto: true }] });
  assert.deepEqual(planTrackingLinks([com({ fulfillments: two, linkedQty: 1 })], [o(1)]).links, [{ orderId: 10, commitmentId: 1, quantity: 2, existing: 1 }]);
  assert.deepEqual(planTrackingLinks([com({ fulfillments: two, linkedQty: 2 })], [o(2)]).links, []);
  const r = planTrackingLinks([com({ fulfillments: two, linkedQty: 4, commitmentAmount: 4 })], [o(1)]);
  assert.deepEqual(r.unplaced, [{ orderId: 10, commitmentId: 1, reason: 'tracking-too-many' }]);
});

test('a link to a commitment the order\'s tracking does not match blocks it', () => {
  const o: TrackOrder = { id: 10, trackingNumbers: '1ZTEST0000000001', eligible: true, bigSky: [{ commitmentId: 9, quantity: 1 }] };
  assert.deepEqual(planTrackingLinks([com()], [o]).links, []);
});

test('a link a person set is not raised, one this linker made is; the plan reports every matched commitment', () => {
  const c = com();
  const mine = planTrackingLinks([c], [{ ...ord(10, '1ZTEST0000000001'), bigSky: [{ commitmentId: 1, quantity: 1 }] }]);
  assert.deepEqual(mine.links, []);
  const auto = planTrackingLinks([c], [{ ...ord(10, '1ZTEST0000000001'), bigSky: [{ commitmentId: 1, quantity: 1, auto: true }] }]);
  assert.deepEqual(auto.links, [{ orderId: 10, commitmentId: 1, quantity: 2, existing: 1 }]);
  assert.deepEqual([...(auto.matched.get(10) ?? [])], [1]);
});

test('a short tracking number carried by both the scan and the order links nothing (the link needs 12+ characters)', () => {
  const r = planTrackingLinks([com({ fulfillments: [ful(2, ['1234567890'])] })], [ord(10, '1234567890')]);
  assert.deepEqual([r.links, r.unplaced], [[], []]);
});
