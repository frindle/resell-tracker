import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeBulk, planBatchDelete } from './bulkResult.ts';

test('planBatchDelete skips locked and missing orders', () => {
  const { deletable, results } = planBatchDelete([1, 2, 3, 1], [
    { id: 1, locked: false }, { id: 2, locked: true },
  ]);
  assert.deepEqual(deletable, [1]);
  assert.deepEqual(results, [
    { id: 1, ok: true },
    { id: 2, ok: false, reason: 'locked' },
    { id: 3, ok: false, reason: 'not found' },
  ]);
});

test('summarizeBulk reports partial failure counts', () => {
  const s = summarizeBulk('Delete', [
    { id: 1, ok: true }, { id: 2, ok: false, reason: 'locked' }, { id: 3, ok: false, reason: 'locked' },
  ]);
  assert.deepEqual(s.okIds, [1]);
  assert.deepEqual(s.failedIds, [2, 3]);
  assert.equal(s.message, 'Delete: 1 done, 2 failed (locked)');
});

test('summarizeBulk all ok and all failed', () => {
  assert.equal(summarizeBulk('Lock', [{ id: 1, ok: true }]).message, 'Lock: 1 done');
  assert.equal(summarizeBulk('Lock', [{ id: 1, ok: false }]).message, 'Lock: all 1 failed');
});
