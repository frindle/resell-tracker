import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCostcoReceiptText, receiptGifts } from './costcoReceiptPage.ts';

// Made-up values, laid out like the receipt window's text (tabs between cells, the quantity line before its item).
const BARCODE = '21999900100422703041530';
const TEXT = [
  'In-Warehouse Receipt', 'Print Receipt', 'SAMPLE TOWN #9999', '1 EXAMPLE WAY', BARCODE, 'Member 000000000000',
  'E\t100001\tORG CARROTS\t9.79 N', '\t2 @ 79.99\t', '\t282\tUBER EATS\t159.98 N', '\t100002\tPAPER TOWELS\t1,024.50 Y',
  '\t345678\t/100002\t4.00-', '\tSUBTOTAL\t1,190.27', '\tTAX\t8.38', '****\tTOTAL\t1,198.65',
  'XXXXXXXXXXXX0000 CHIP read', 'Visa\t1,198.65', '03/04/2027\t15:30\t9999 1 42 7', 'TOTAL NUMBER OF ITEMS SOLD = 4',
].join('\n');

test('reads the number, day, totals and items of a warehouse receipt', () => {
  const r = parseCostcoReceiptText(TEXT)!;
  assert.equal(r.transactionBarcode, BARCODE);
  assert.equal(r.transactionDate, '2027-03-04');
  assert.deepEqual([r.total, r.subTotal, r.taxes], [1198.65, 1190.27, 8.38]);
  assert.deepEqual(r.itemArray!.map(i => [i.itemNumber, i.itemDescription01, i.unit, i.amount, i.taxFlag]), [
    ['100001', 'ORG CARROTS', 1, 9.79, 'N'], ['282', 'UBER EATS', 2, 159.98, 'N'], ['100002', 'PAPER TOWELS', 1, 1024.5, 'Y'], ['345678', '/100002', 1, -4, null],
  ]);
});

test('keeps neither the member number nor the card line', () => {
  assert.doesNotMatch(JSON.stringify(parseCostcoReceiptText(TEXT)), /000000000000|XXXX|Visa|Member/);
});

test('a page without a receipt number or a TOTAL is no receipt', () => {
  assert.equal(parseCostcoReceiptText('Showing 1 - 10 of 12\nTotal $240.09'), null);
  assert.equal(parseCostcoReceiptText(TEXT.replace(BARCODE, '')), null);
  assert.equal(parseCostcoReceiptText(TEXT.replace(/.*TOTAL\t1,198.65/, '')), null);
});

test('a refund receipt keeps its minus sign', () => {
  assert.equal(parseCostcoReceiptText(`${BARCODE}\n****\tTOTAL\t-25.00`)!.total, -25);
  assert.equal(parseCostcoReceiptText(`${BARCODE}\n****\tTOTAL\t25.00-`)!.total, -25);
});

test('gift card lines: a known brand or GC, not groceries, discounts or small items', () => {
  const item = (itemDescription01: string, amount: number) => ({ itemNumber: '1', itemDescription01, amount });
  assert.deepEqual(receiptGifts(parseCostcoReceiptText(TEXT), []), [{ name: 'UBER EATS', cents: 15998 }]);
  assert.deepEqual(receiptGifts({ itemArray: [item('SAMPLE GC 4PK', 74.99), item('CORNER BISTRO', 79.99), item('ORG APPLE', 6.99), item('/UBER EATS', 30)] }, ['Corner Bistro']).map(g => g.name), ['SAMPLE GC 4PK', 'CORNER BISTRO']);
  assert.deepEqual(receiptGifts(null, []), []);
});
