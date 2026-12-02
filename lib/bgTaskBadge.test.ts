import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bgTaskBadge } from './bgTaskBadge.ts';

const acc = { status: 'ACCEPTED_WITHOUT_DISCOUNT', effect: 'Accepted without discount', damaged: false, discount: null };

test('bgTaskBadge: none -> null', () => {
  assert.equal(bgTaskBadge([]), null);
});

test('bgTaskBadge: counts accepted units', () => {
  const b = bgTaskBadge([acc, acc])!;
  assert.equal(b.text, 'BG accepted · 2 units');
  assert.equal(b.title, 'Accepted without discount\nAccepted without discount');
  assert.equal(bgTaskBadge([acc])!.text, 'BG accepted · 1 unit');
});

test('bgTaskBadge: largest discount and damaged suffix', () => {
  const b = bgTaskBadge([{ ...acc, discount: 5 }, { ...acc, discount: 10, damaged: true }])!;
  assert.equal(b.text, 'BG accepted (discount 10) · 2 units · damaged');
  assert.deepEqual(b.parts, ['BG accepted (discount 10)', '2 units', 'damaged']);
});

test('bgTaskBadge: damaged-only task is not counted as accepted', () => {
  const b = bgTaskBadge([{ status: 'TICKET', effect: null, damaged: true, discount: 0 }])!;
  assert.equal(b.text, 'BG flagged · 1 unit · damaged');
});
