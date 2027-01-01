import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkParts } from './parts.ts';

test('checkParts', () => {
  assert.equal(checkParts(5000, [{ categoryId: 1, amountCents: 3000 }, { categoryId: 2, amountCents: null }]), null);
  assert.equal(checkParts(5000, [{ categoryId: 1, amountCents: 3000 }, { categoryId: 2, amountCents: 2000 }]), null);
  assert.ok(checkParts(5000, [{ categoryId: 1, amountCents: 3000 }, { categoryId: 2, amountCents: 1000 }]));
  assert.ok(checkParts(5000, [{ categoryId: 1, amountCents: 5000 }, { categoryId: 2, amountCents: null }]));
  assert.ok(checkParts(5000, [{ categoryId: 1, amountCents: null }, { categoryId: 2, amountCents: null }]));
  assert.equal(checkParts(5000, [{ categoryId: 1, amountCents: 2500 }, { categoryId: 1, amountCents: 2500 }]), null, 'two parts can share a category');
  assert.ok(checkParts(5000, [{ categoryId: 1, amountCents: 0 }, { categoryId: 2, amountCents: 5000 }]));
  assert.ok(checkParts(5000, [{ categoryId: 1, amountCents: 12.5 }, { categoryId: 2, amountCents: null }]));
  assert.ok(checkParts(5000, [{ categoryId: 1, amountCents: null }]));
  const many = Array.from({ length: 21 }, (_, i) => ({ categoryId: i, amountCents: 1 }));
  assert.ok(checkParts(21, many));
  assert.equal(checkParts(20, many.slice(0, 20)), null);
});
