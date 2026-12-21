import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faceValueFromTexts, releaseValue } from './egiftFaceValue.ts';

test('one amount read off the page is the face value', () => {
  assert.equal(faceValueFromTexts(['Your Instacart gift card', '$100.00', '$100']), 100);
  assert.equal(faceValueFromTexts(['Value $25']), 25);
  assert.equal(faceValueFromTexts(['$1,250.50']), 1250.5);
});

test('no amount, or two different amounts, leaves it unset', () => {
  assert.equal(faceValueFromTexts(['no money here', 'ABCD1234']), null);
  assert.equal(faceValueFromTexts(['$100.00', '$4,250.00']), null);
  assert.equal(faceValueFromTexts([]), null);
});

test('a held card is released only by a confirmed read whose amount fits', () => {
  assert.equal(releaseValue(0, 'CONFIRMED', 100), 100);
  assert.equal(releaseValue(100, 'CONFIRMED', 100), 100); // rebuilt card that took its order's face value
  assert.equal(releaseValue(100, 'CONFIRMED', 25), null);
  assert.equal(releaseValue(100, 'MISMATCH', 100), null);
  assert.equal(releaseValue(0, 'CONFIRMED', null), null);
});
