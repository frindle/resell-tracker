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
