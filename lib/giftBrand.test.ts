import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalGiftBrand } from './giftBrand.ts';

test('Retail Therapy aliases', () => {
  for (const n of ['One4all Retail Therapy eGift Card', 'One4all Retail Therapy', 'Retail Therapy eGift', ' retail  therapy ']) {
    assert.equal(canonicalGiftBrand(n), 'Retail Therapy', n);
  }
  assert.equal(canonicalGiftBrand('Retail Therapy Extra'), 'Retail Therapy Extra');
});
