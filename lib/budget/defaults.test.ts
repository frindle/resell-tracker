import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CATEGORIES } from './defaults.ts';

test('27 defaults, unique names, the two excluded ones autoSort needs exist', () => {
  assert.equal(DEFAULT_CATEGORIES.length, 27);
  assert.equal(new Set(DEFAULT_CATEGORIES.map(c => c.name.toLowerCase())).size, 27);
  assert.deepEqual(DEFAULT_CATEGORIES.filter(c => c.kind === 'excluded').map(c => c.name), ['Transfers', 'Card payments']);
  assert.equal(DEFAULT_CATEGORIES.filter(c => c.kind === 'income').length, 4);
  assert.ok(DEFAULT_CATEGORIES.every(c => c.name.length <= 60 && c.groupName.length <= 40));
});
