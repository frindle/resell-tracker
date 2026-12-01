import test from 'node:test';
import assert from 'node:assert/strict';
import { isSafeReceiptBarcode } from './costcoReceiptMatch.ts';

test('receipt barcodes that could climb out of the order directory are refused (finding 84)', () => {
  assert.equal(isSafeReceiptBarcode('/../../../costco-x'), false);
  assert.equal(isSafeReceiptBarcode('..'), false);
  assert.equal(isSafeReceiptBarcode('a/b'), false);
  assert.equal(isSafeReceiptBarcode('a.b'), false);
  assert.equal(isSafeReceiptBarcode(''), false);
  assert.equal(isSafeReceiptBarcode(42), false);
  assert.equal(isSafeReceiptBarcode('21104100800401202411140918'), true);
  assert.equal(isSafeReceiptBarcode('abc-DEF_12'), true);
});
