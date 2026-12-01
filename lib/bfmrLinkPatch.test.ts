import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planLinkPatch } from './bfmrLinkPatch.ts';

const link = { id: 1, orderId: 10, reservationId: 5, quantity: 1, trackingNumber: 'TRK1' };
const res = { qty: 2, bfmrOrderId: null };

test('raising quantity above the reservation qty is refused', () => {
  const r = planLinkPatch(link, [link], res, '111-2223334-5556667', { quantity: 3 });
  assert.equal(r.ok, false);
});

test('sibling links count against the reservation budget', () => {
  const sibling = { id: 2, reservationId: 5, quantity: 1, trackingNumber: 'TRK2' };
  const r = planLinkPatch(link, [link, sibling], res, null, { quantity: 2 });
  assert.equal(r.ok, false);
});

test('quantity within the budget is allowed and floored', () => {
  const r = planLinkPatch(link, [link], res, null, { quantity: 2.9 });
  assert.deepEqual(r, { ok: true, patch: { quantity: 2 } });
});

test('re-saving a link with its own tracking is not a duplicate', () => {
  const r = planLinkPatch(link, [link], res, null, { trackingNumber: 'trk1' });
  assert.equal(r.ok, true);
});

test('tracking that duplicates a sibling on the same reservation is refused', () => {
  const sibling = { id: 2, reservationId: 5, quantity: 1, trackingNumber: 'TRK2' };
  const r = planLinkPatch(link, [link, sibling], res, null, { trackingNumber: 'TRK2' });
  assert.equal(r.ok, false);
});

test('value-only edits skip the guard', () => {
  const r = planLinkPatch({ ...link, quantity: 9 }, [{ ...link, quantity: 9 }], res, null, { value: 12.5 });
  assert.deepEqual(r, { ok: true, patch: { value: 12.5 } });
});

test('lowering quantity succeeds on an already over-allocated reservation', () => {
  const big = { ...link, quantity: 3 };
  const sibling = { id: 2, reservationId: 5, quantity: 2, trackingNumber: 'TRK2' };
  const r = planLinkPatch(big, [big, sibling], res, null, { quantity: 2 });
  assert.deepEqual(r, { ok: true, patch: { quantity: 2 } });
});

test('raising quantity on an over-allocated reservation is still refused', () => {
  const big = { ...link, quantity: 3 };
  const r = planLinkPatch(big, [big], res, null, { quantity: 4 });
  assert.equal(r.ok, false);
});

test('fixing tracking succeeds on an over-allocated reservation', () => {
  const big = { ...link, quantity: 3 };
  const r = planLinkPatch(big, [big], res, null, { trackingNumber: 'NEW1' });
  assert.deepEqual(r, { ok: true, patch: { trackingNumber: 'NEW1' } });
});

test('edits succeed when the reservation contradicts the order number', () => {
  const contra = { qty: 2, bfmrOrderId: '111-1111111-1111111' };
  const big = { ...link, quantity: 2 };
  assert.equal(planLinkPatch(big, [big], contra, '222-2222222-2222222', { trackingNumber: 'NEW1' }).ok, true);
  assert.equal(planLinkPatch(big, [big], contra, '222-2222222-2222222', { quantity: 1 }).ok, true);
});

test('keeping the same quantity or tracking does not re-run the guards', () => {
  const big = { ...link, quantity: 3 };
  assert.equal(planLinkPatch(big, [big], res, null, { quantity: 3 }).ok, true);
});
