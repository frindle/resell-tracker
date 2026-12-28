import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transferHints } from './transferHints.ts';

const it = (txnId: number, accountId: number, date: string, cents: number) => ({ txnId, accountId, date, cents });

test('opposite amounts on two accounts within five days pair up', () => {
  assert.deepEqual([...transferHints([it(1, 1, '2026-01-03', -50000), it(2, 2, '2026-01-05', 50000)])].sort(), [1, 2]);
});
test('same account, six days apart, or unequal amounts pair nothing', () => {
  assert.equal(transferHints([it(1, 1, '2026-01-03', -50000), it(2, 1, '2026-01-05', 50000)]).size, 0);
  assert.equal(transferHints([it(1, 1, '2026-01-03', -50000), it(2, 2, '2026-01-09', 50000)]).size, 0);
  assert.equal(transferHints([it(1, 1, '2026-01-03', -50000), it(2, 2, '2026-01-04', 49999)]).size, 0);
});
test('two candidates: the nearest date pairs, the other stays out', () => {
  const s = transferHints([it(1, 1, '2026-01-03', -50000), it(2, 2, '2026-01-07', 50000), it(3, 2, '2026-01-04', 50000)]);
  assert.deepEqual([...s].sort(), [1, 3]);
});
test('a tie on date goes to the lower txnId', () => {
  const s = transferHints([it(1, 1, '2026-01-03', -100), it(5, 2, '2026-01-04', 100), it(4, 2, '2026-01-02', 100)]);
  assert.deepEqual([...s].sort(), [1, 4]);
});
