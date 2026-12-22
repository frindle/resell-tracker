import test from 'node:test';
import assert from 'node:assert/strict';
import { editCommitmentBody, editCommitmentForm, bgEditError, pickCommitmentToEdit, countProblem } from './bgCommitmentEdit.ts';

const rec = (over: Record<string, unknown> = {}) => ({
  key: 'key-a', status: 'ACTIVE', editable: true, fulfilled: 0, count: 3,
  deal: { key: 'deal-1' }, item: { key: 'item-1' }, ...over,
});

test('the body names the commitment by its key and sends count, as BG\'s web app does', () => {
  assert.deepEqual(editCommitmentBody('key-a', 0), { commitment_id: 'key-a', count: 0 });
});

test('only status SUCCESS counts as an edit', () => {
  assert.equal(bgEditError({ status: 'SUCCESS', message: 'ok' }), null);
  assert.equal(
    bgEditError({ status: 'FAIL', message: 'NOT_ENOUGH_INFO', payload: { POST: ['commitment_id'] } }),
    'BuyingGroup edit_commitment FAIL: NOT_ENOUGH_INFO (needs commitment_id)',
  );
  assert.equal(bgEditError({ status: 'FAIL' }), 'BuyingGroup edit_commitment FAIL');
  assert.equal(bgEditError(null), 'BuyingGroup edit_commitment no status');
  assert.equal(bgEditError('oops'), 'BuyingGroup edit_commitment no status');
});

test('picks the one open commitment for the deal item', () => {
  const list = [rec({ key: 'old', status: 'VOIDED' }), rec(), rec({ key: 'other', item: { key: 'item-2' } })];
  const got = pickCommitmentToEdit(list, 'deal-1', 'item-1');
  assert.ok('rec' in got && got.rec.key === 'key-a');
  const partial = pickCommitmentToEdit([rec({ status: 'PARTIALLY FULFILLED' })], 'deal-1', 'item-1');
  assert.ok('rec' in partial);
});

test('no open commitment, two open ones, or no key: an error, never a guess', () => {
  assert.deepEqual(pickCommitmentToEdit([rec({ status: 'FULFILLED' })], 'deal-1', 'item-1'), { error: 'no active BG commitment for that deal item' });
  const two = pickCommitmentToEdit([rec(), rec({ key: 'key-b' })], 'deal-1', 'item-1');
  assert.ok('error' in two && two.error.startsWith('2 active'));
  assert.deepEqual(pickCommitmentToEdit([rec({ key: '' })], 'deal-1', 'item-1'), { error: 'the BG commitment has no key' });
  // One visible match on a partial list may not be the only one: refuse rather than edit it.
  const partialList = pickCommitmentToEdit([rec()], 'deal-1', 'item-1', false);
  assert.ok('error' in partialList && partialList.error.includes('incomplete commitment list'));
});

test('count rules match BG\'s form: whole, not below fulfilled, editable and open only', () => {
  assert.equal(countProblem(rec(), 0), null);
  assert.equal(countProblem(rec({ fulfilled: 4, count: 6, status: 'PARTIALLY FULFILLED' }), 4), null);
  assert.match(countProblem(rec({ fulfilled: 4 }), 3) ?? '', /below the 4 unit/);
  assert.match(countProblem(rec(), -1) ?? '', /whole number/);
  assert.match(countProblem(rec(), 1.5) ?? '', /whole number/);
  assert.match(countProblem(rec({ editable: false }), 1) ?? '', /not editable/);
  assert.match(countProblem(rec({ status: 'VOIDED' }), 1) ?? '', /VOIDED/);
});

test('the edit goes to BG as form fields, not JSON', () => {
  const f = editCommitmentForm('key-a', 0);
  assert.ok(f instanceof FormData);
  assert.deepEqual([...f.entries()], [['commitment_id', 'key-a'], ['count', '0']]);
});
