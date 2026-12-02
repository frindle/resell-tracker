import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bgTaskBadge } from './bgTaskBadge.ts';

const acc = { status: 'ACCEPTED_WITHOUT_DISCOUNT', effect: 'Accepted without discount', damaged: false, discount: null };
const flagged = { status: 'TICKET', effect: null, damaged: true, discount: 0 };

test('bgTaskBadge: none -> null', () => {
  assert.equal(bgTaskBadge([]), null);
});

test('bgTaskBadge: accepted without a discount adds nothing to Processed', () => {
  assert.equal(bgTaskBadge([acc, acc]), null);
  assert.equal(bgTaskBadge([{ ...acc, damaged: true }]), null);
});

test('bgTaskBadge: accepted with a discount shows the largest one and the units it hit', () => {
  const b = bgTaskBadge([{ ...acc, discount: 5 }, { ...acc, discount: 10, damaged: true }, acc])!;
  assert.equal(b.text, 'BG discount 10 · 2 units');
  assert.deepEqual(b.parts, ['BG discount 10', '2 units']);
  assert.equal(b.issue, false);
  assert.equal(b.title, 'Accepted without discount\nAccepted without discount\nAccepted without discount');
});

test('bgTaskBadge: a unit still under review shows its issue', () => {
  const b = bgTaskBadge([flagged])!;
  assert.equal(b.text, 'BG: damaged · 1 unit');
  assert.equal(b.title, 'TICKET (damaged)');
  assert.equal(b.issue, true);
  assert.equal(bgTaskBadge([acc, flagged, flagged])!.text, 'BG: damaged · 2 units');
});
