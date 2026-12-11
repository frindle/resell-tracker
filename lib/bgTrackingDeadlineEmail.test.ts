import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBgTrackingDeadline } from './bgTrackingDeadlineEmail.ts';

// Synthetic: made-up deal id and product.
const SUBJECT = 'Action Required: Tracking Upload Deadline Now Active';
const REL = 'Dear Test Buyer, A Tracking Upload Deadline is now active for a deal you\'ve committed to. Deal: DL-900001 — Example Widget 15, Gray, 8GB - 3 Months Included You have 12 hours remaining to upload your tracking information for this deal. Important: All tracking information must be uploaded before the deadline.';
const RECEIVED = new Date('2026-12-10T18:00:00Z');

test('relative deadline: received time plus the hours stated', () => {
  const r = parseBgTrackingDeadline(SUBJECT, REL, RECEIVED)!;
  assert.equal(r.dealId, 'DL-900001');
  assert.equal(r.product, 'Example Widget 15, Gray, 8GB - 3 Months Included');
  assert.equal(r.basis, 'relative');
  assert.equal(r.dueAt?.toISOString(), '2026-12-11T06:00:00.000Z');
});

test('relative deadline with days; no received date gives no deadline', () => {
  const body = 'Deal: DL-900002 — Example Gadget You have 2 days remaining to upload your tracking.';
  assert.equal(parseBgTrackingDeadline(SUBJECT, body, RECEIVED)?.dueAt?.toISOString(), '2026-12-12T18:00:00.000Z');
  const none = parseBgTrackingDeadline(SUBJECT, body, null)!;
  assert.equal(none.dueAt, null);
  assert.equal(none.basis, 'none');
});

test('absolute deadline: stated zone is honored, Pacific when none', () => {
  const et = 'Deal: DL-900003 — Example Gadget Upload your tracking by 12/20/2026 11:59 PM ET.';
  assert.equal(parseBgTrackingDeadline(SUBJECT, et, RECEIVED)?.dueAt?.toISOString(), '2026-12-21T04:59:00.000Z');
  const pt = 'Deal: DL-900003 — Example Gadget Upload your tracking before December 20, 2026.';
  assert.equal(parseBgTrackingDeadline(SUBJECT, pt, RECEIVED)?.dueAt?.toISOString(), '2026-12-21T07:59:59.000Z');
  const am = 'Deal: DL-900003 — Example Gadget by 12/20/2026 12:00 AM PST';
  assert.equal(parseBgTrackingDeadline(SUBJECT, am, RECEIVED)?.dueAt?.toISOString(), '2026-12-20T08:00:00.000Z');
});

test('not a deadline mail, or no deal id', () => {
  assert.equal(parseBgTrackingDeadline('Your order shipped', 'Deal: DL-900001', RECEIVED), null);
  assert.equal(parseBgTrackingDeadline(SUBJECT, 'You have 3 hours remaining', RECEIVED), null);
});
