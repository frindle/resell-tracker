import test from 'node:test';
import assert from 'node:assert/strict';
import { collectRejectedItems } from './bfmrRejected.ts';

test('rejected items are collected from shipments', async () => {
  const r = await collectRejectedItems(['T1'], async () => [{ rejected_items: [{ name: 'Widget', issue_with_reason: ['damaged', 'opened'] }] }]);
  assert.equal(r.failed, false);
  assert.deepEqual(r.rejected, [{ name: 'Widget', reason: 'damaged, opened' }]);
});

test('a clean lookup reports no rejections and not failed', async () => {
  const r = await collectRejectedItems(['T1'], async () => [{}]);
  assert.deepEqual(r, { rejected: [], failed: false });
});

test('a thrown lookup is flagged failed so the caller does not record "checked, none"', async () => {
  const r = await collectRejectedItems(['T1', 'T2'], async t => {
    if (t === 'T1') throw new Error('502');
    return [];
  });
  assert.equal(r.failed, true);
  assert.deepEqual(r.rejected, []);
});

test('partial failure still returns the items found but is flagged failed', async () => {
  const r = await collectRejectedItems(['A', 'B'], async t => {
    if (t === 'A') throw new Error('timeout');
    return [{ rejected_items: [{ name: 'X', issue_with_reason: 'bad' }] }];
  });
  assert.equal(r.failed, true);
  assert.equal(r.rejected.length, 1);
});
