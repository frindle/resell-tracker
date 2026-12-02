import test from 'node:test';
import assert from 'node:assert/strict';
import { returnStage, leastAdvancedOpenStage, hasOpenReturns, isFullyReturned, isReturnStatus, RETURN_STATUS_LABELS, RETURN_STAGE_LABELS } from './returnStatus.ts';

test('requested with no label is pending', () => {
  assert.equal(returnStage({ status: 'requested' }), 'pending');
  assert.equal(returnStage({ status: 'requested', returnTracking: null }), 'pending');
  assert.equal(returnStage({ status: 'requested', returnTracking: '   ' }, { hasLabelPdf: false }), 'pending');
});

test('requested with a tracking number or a label PDF is label_sent', () => {
  assert.equal(returnStage({ status: 'requested', returnTracking: 'TRK-TEST-1' }), 'label_sent');
  assert.equal(returnStage({ status: 'requested' }, { hasLabelPdf: true }), 'label_sent');
});

test('later statuses map straight across, label or not', () => {
  assert.equal(returnStage({ status: 'in_transit' }), 'en_route');
  assert.equal(returnStage({ status: 'received', returnTracking: 'TRK-TEST-1' }), 'processed');
  assert.equal(returnStage({ status: 'refunded' }, { hasLabelPdf: true }), 'refunded');
  assert.equal(returnStage({ status: 'rejected' }), 'rejected');
});

test('BG groupStatus alone is not a label signal', () => {
  for (const groupStatus of ['READY', 'LABEL', 'TICKET']) {
    assert.equal(returnStage({ status: 'requested', groupStatus } as { status: string }), 'pending');
  }
});

test('unknown status reads as pending', () => {
  assert.equal(returnStage({ status: 'bogus' }), 'pending');
});

test('least advanced open stage ignores refunded and rejected', () => {
  assert.equal(leastAdvancedOpenStage(['en_route', 'label_sent', 'processed']), 'label_sent');
  assert.equal(leastAdvancedOpenStage(['processed', 'pending']), 'pending');
  assert.equal(leastAdvancedOpenStage(['refunded', 'rejected']), null);
  assert.equal(leastAdvancedOpenStage([]), null);
});

test('cancelled is its own closed stage, label or not, and is never open', () => {
  assert.equal(returnStage({ status: 'cancelled', returnTracking: 'TRK-TEST-1' }, { hasLabelPdf: true }), 'cancelled');
  assert.equal(RETURN_STATUS_LABELS.cancelled, 'Return not needed');
  assert.equal(RETURN_STAGE_LABELS.cancelled, 'Return not needed');
  assert.equal(leastAdvancedOpenStage(['cancelled']), null);
  assert.equal(hasOpenReturns([{ status: 'cancelled' }]), false);
  assert.ok(isReturnStatus('cancelled'));
});

test('a cancelled return counts no units and no cost', () => {
  assert.equal(isFullyReturned([{ quantity: 1, status: 'cancelled' }], [1]), false);
  assert.equal(isFullyReturned([{ quantity: 1, status: 'cancelled' }, { quantity: 1, status: 'requested' }], [1]), true);
});

test('labels', () => {
  assert.equal(RETURN_STATUS_LABELS.requested, 'Return pending');
  assert.equal(RETURN_STATUS_LABELS.in_transit, 'En route');
  assert.equal(RETURN_STATUS_LABELS.received, 'Processed');
  assert.equal(RETURN_STAGE_LABELS.label_sent, 'Label sent');
});
