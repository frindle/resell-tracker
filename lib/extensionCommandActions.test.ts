import test from 'node:test';
import assert from 'node:assert/strict';
import { planRetry, retryType, retryTarget, retryTargetFor, retryQueuedMessage, canCancel, type QueueRow } from './extensionCommandActions.ts';

const row = (o: Partial<QueueRow> & { id: number }): QueueRow => ({
  type: 'SYNC_AMAZON_PAGES', payload: null, status: 'pending', targetBrowser: 'chrome', ...o,
});

test('retryType: Amazon types stay on the extension, the legacy full sync becomes page capture', () => {
  assert.equal(retryType('SYNC_AMAZON_PAGES'), 'SYNC_AMAZON_PAGES');
  assert.equal(retryType('SYNC_AMAZON'), 'SYNC_AMAZON_PAGES');
  assert.equal(retryType('TRACK_AMAZON'), 'TRACK_AMAZON');
  assert.equal(retryType('SYNC_AMAZON_ORDER'), 'SYNC_AMAZON_ORDER');
  assert.equal(retryType('SYNC_WALMART'), 'SYNC_WALMART');
  assert.equal(retryType('SYNC_BIGSKY'), null);
});

test('retryTarget: Amazon is never the sidecar', () => {
  for (const t of ['SYNC_AMAZON', 'SYNC_AMAZON_PAGES', 'SYNC_AMAZON_ORDER', 'TRACK_AMAZON']) assert.equal(retryTarget(t), 'chrome');
  assert.equal(retryTarget('SYNC_WALMART'), 'sidecar');
  assert.equal(retryTarget('SYNC_COSTCO_ORDER'), 'chrome');
  assert.equal(retryTarget('SYNC_COSTCO'), 'chrome');
  assert.equal(retryTarget('SYNC_WALMART_ORDER'), 'sidecar');
  assert.equal(retryType('SYNC_WALMART_ORDER'), 'SYNC_WALMART_ORDER');
  assert.equal(retryTarget('SYNC_BFMR'), null);
});

test('a failed return-label fetch can be retried, on its own extension target, payload and all', () => {
  assert.equal(retryType('FETCH_RETURN_LABEL'), 'FETCH_RETURN_LABEL');
  const payload = '{"orderNumber":"111-0000000-0000000","rmaId":"Abc123","url":"https://www.amazon.com/spr/returns/label/x"}';
  const cmd = row({ id: 9, type: 'FETCH_RETURN_LABEL', status: 'failed', payload });
  assert.deepEqual(planRetry(cmd, [cmd]), { kind: 'create', type: 'FETCH_RETURN_LABEL', payload, targetBrowser: 'chrome' });
  // A copy already waiting is reused, not doubled.
  const waiting = row({ id: 10, type: 'FETCH_RETURN_LABEL', payload });
  assert.deepEqual(planRetry(cmd, [cmd, waiting]), { kind: 'already', id: 10 });
});

test('retry of a queued Amazon row already on the extension is a no-op kick', () => {
  const cmd = row({ id: 1 });
  assert.deepEqual(planRetry(cmd, [cmd]), { kind: 'already', id: 1 });
});

test('retry of a stale sidecar-targeted Amazon row re-points it at the extension', () => {
  const cmd = row({ id: 2, type: 'TRACK_AMAZON', targetBrowser: 'sidecar', payload: '{"a":1}' });
  assert.deepEqual(planRetry(cmd, [cmd]), { kind: 'retarget', id: 2, type: 'TRACK_AMAZON', targetBrowser: 'chrome' });
});

test('retry merges into an existing pending extension copy', () => {
  const cmd = row({ id: 3, type: 'TRACK_AMAZON', payload: 'p', targetBrowser: 'sidecar' });
  const copy = row({ id: 4, type: 'TRACK_AMAZON', payload: 'p' });
  assert.deepEqual(planRetry(cmd, [cmd, copy]), { kind: 'merge', deleteId: 3, keepId: 4 });
});

test('retry of a failed legacy SYNC_AMAZON creates one extension page capture', () => {
  const cmd = row({ id: 5, type: 'SYNC_AMAZON', status: 'failed', targetBrowser: 'sidecar' });
  assert.deepEqual(planRetry(cmd, []), { kind: 'create', type: 'SYNC_AMAZON_PAGES', payload: null, targetBrowser: 'chrome' });
});

test('retry of a failed Amazon row does not duplicate a pending extension copy', () => {
  const failed = row({ id: 8, type: 'SYNC_AMAZON_ORDER', status: 'failed', payload: 'p' });
  const copy = row({ id: 9, type: 'SYNC_AMAZON_ORDER', payload: 'p' });
  assert.deepEqual(planRetry(failed, [copy]), { kind: 'already', id: 9 });
});

test('retry of a failed Walmart row goes to the sidecar', () => {
  const failed = row({ id: 12, type: 'SYNC_WALMART', status: 'failed', targetBrowser: 'sidecar' });
  assert.deepEqual(planRetry(failed, []), { kind: 'create', type: 'SYNC_WALMART', payload: null, targetBrowser: 'sidecar' });
});

test('retry of a failed Costco row goes to the extension', () => {
  const failed = row({ id: 13, type: 'SYNC_COSTCO', status: 'failed', targetBrowser: 'sidecar' });
  assert.deepEqual(planRetry(failed, []), { kind: 'create', type: 'SYNC_COSTCO', payload: null, targetBrowser: 'chrome' });
});

test('running and unsupported rows are refused', () => {
  assert.equal(planRetry(row({ id: 10, status: 'running' }), []).kind, 'busy');
  assert.equal(planRetry(row({ id: 11, type: 'SYNC_BIGSKY' }), []).kind, 'unsupported');
});

test('only pending rows can be cancelled', () => {
  assert.equal(canCancel('pending'), true);
  assert.equal(canCancel('running'), true);
  assert.equal(canCancel('done'), false);
  assert.equal(canCancel('failed'), false);
});

test('BFMR retry keeps its original target', () => {
  const pend = row({ id: 23, type: 'SYNC_BFMR', targetBrowser: 'chrome' });
  assert.deepEqual(planRetry(pend, [pend]), { kind: 'already', id: 23 });
  const failed = row({ id: 24, type: 'SYNC_BFMR', status: 'failed', targetBrowser: 'chrome' });
  assert.deepEqual(planRetry(failed, []), { kind: 'create', type: 'SYNC_BFMR', payload: null, targetBrowser: 'chrome' });
});

test('retryTargetFor: fixed-worker types use their worker, SYNC_BFMR keeps the row target', () => {
  assert.equal(retryTargetFor({ type: 'SYNC_WALMART', targetBrowser: null }), 'sidecar');
  assert.equal(retryTargetFor({ type: 'SYNC_AMAZON', targetBrowser: null }), 'chrome');
  assert.equal(retryTargetFor({ type: 'SYNC_BFMR', targetBrowser: 'sidecar' }), 'sidecar');
  assert.equal(retryTargetFor({ type: 'SYNC_BFMR', targetBrowser: 'chrome' }), 'chrome');
});

test('retryQueuedMessage names the target the server used, not a guess', () => {
  assert.equal(retryQueuedMessage({ action: 'queued', id: 7, target: 'sidecar' }), 'Queued for the sidecar (#7)');
  assert.equal(retryQueuedMessage({ action: 'already-queued', id: 8, target: 'chrome' }), 'Already queued for the browser extension (#8)');
  assert.equal(retryQueuedMessage({ action: 'queued', id: 9, target: null }), 'Queued for a worker (#9)');
  assert.equal(retryQueuedMessage({}), 'Queued for a worker (#?)');
});

test('retry of a failed eGift capture re-reads its saved link; its scrubbed payload is never copied', () => {
  for (const type of ['FETCH_AMAZON_EGIFT', 'FETCH_UBER_EGIFT', 'FETCH_CASHSTAR_EGIFT']) {
    const cmd: QueueRow = { id: 20, type, payload: '{"orderId":7,"linkId":3}', status: 'failed', targetBrowser: 'chrome' };
    assert.deepEqual(planRetry(cmd, [cmd]), { kind: 'link', orderId: 7, linkId: 3 });
  }
});

test('a captured eGift, or one whose payload lost its ids, is not retried from Sync Status', () => {
  const done: QueueRow = { id: 21, type: 'FETCH_AMAZON_EGIFT', payload: '{"orderId":7,"linkId":3}', status: 'done', targetBrowser: 'chrome' };
  assert.deepEqual(planRetry(done, [done]), { kind: 'unsupported' });
  for (const payload of [null, '{}', '{"orderId":7}', 'not json', '{"orderId":"7","linkId":3}']) {
    const cmd: QueueRow = { id: 22, type: 'FETCH_UBER_EGIFT', payload, status: 'failed', targetBrowser: 'chrome' };
    assert.deepEqual(planRetry(cmd, [cmd]), { kind: 'unsupported' });
  }
});

test('a pending eGift capture still has its link and keeps the usual queue rules', () => {
  const cmd: QueueRow = { id: 23, type: 'FETCH_AMAZON_EGIFT', payload: '{"orderId":7,"linkId":3,"link":"x"}', status: 'pending', targetBrowser: 'chrome' };
  assert.deepEqual(planRetry(cmd, [cmd]), { kind: 'already', id: 23 });
});
