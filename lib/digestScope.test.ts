import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mineUserWhere, mineAnd } from './digestScope.ts';

test('mineUserWhere: owner sees their rows plus untagged (null-user) rows', () => {
  assert.deepEqual(mineUserWhere(1), { OR: [{ userId: 1 }, { userId: null }] });
  assert.deepEqual(mineUserWhere(7), { OR: [{ userId: 7 }, { userId: null }] });
});

test('mineUserWhere: a null ownerId adds no filter (all-user fallback)', () => {
  assert.deepEqual(mineUserWhere(null), {});
});

test('mineAnd: wraps a base that has its own OR under AND, so neither OR is lost', () => {
  const base = { cancelled: false, OR: [{ orderDate: { gte: 0 } }, { id: { in: [1] } }] };
  assert.deepEqual(mineAnd(2, base), {
    AND: [{ OR: [{ userId: 2 }, { userId: null }] }, base],
  });
});

test('mineAnd: a null ownerId returns the base unchanged (same reference)', () => {
  const base = { cancelled: false };
  assert.equal(mineAnd(null, base), base);
});
