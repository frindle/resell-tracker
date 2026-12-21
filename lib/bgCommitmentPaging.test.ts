import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchAllCommitments } from './bgCommitmentPaging.ts';

const rows = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => ({ commitment_id: `CM-${a + i}` }));

test('pages until an empty page: complete', async () => {
  const r = await fetchAllCommitments(async p => ({ commitments: p === 1 ? rows(0, 100) : p === 2 ? rows(100, 155) : [], count: null }));
  assert.equal(r.commitments.length, 155);
  assert.equal(r.complete, true);
});
test('stops complete once the reported total is reached', async () => {
  let calls = 0;
  const r = await fetchAllCommitments(async () => { calls++; return { commitments: rows(0, 10), count: 10 }; });
  assert.equal(r.complete, true);
  assert.equal(calls, 1);
});
test('BG repeating page 1 is a stall: incomplete, so nothing may be judged missing', async () => {
  const r = await fetchAllCommitments(async () => ({ commitments: rows(0, 100), count: null }));
  assert.equal(r.commitments.length, 100);
  assert.equal(r.complete, false);
  assert.equal(r.stalledAt, 2);
});
test('page cap is incomplete', async () => {
  const r = await fetchAllCommitments(async p => ({ commitments: rows(p * 10, p * 10 + 10), count: null }), 3);
  assert.equal(r.commitments.length, 30);
  assert.equal(r.complete, false);
});
