import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkReceiptBytes, receiptAttachments, orderReceiptDoc, LEDGER_RECEIPT_MAX_BYTES, centsText } from './darkbloomReceipt.ts';
import { buildReceiptPdf } from './darkbloomReceiptPdf.ts';
import type { PurchaseOrder } from './darkbloomPurchase.ts';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('body')]);
const order = (o: Partial<PurchaseOrder> = {}): PurchaseOrder => ({
  id: 7, platform: 'Amazon', orderNumber: '111-2222222-3333333', orderDate: '2026-11-20', cost: 20.58, shippingCost: 0, taxAmount: null, subtotalAmount: null,
  itemDescription: null, cardLast4: '4242', darkbloomCategory: 'supplies', darkbloomMachineId: null, bloomEntryId: null, bloomPushedSig: null, bloomRev: 0, cancelled: false, ...o,
});

test('receipt bytes: type from the bytes, ledger limits', () => {
  assert.deepEqual(checkReceiptBytes(PNG), { ok: true, mime: 'image/png', ext: '.png' });
  assert.equal(checkReceiptBytes(Buffer.from('%PDF-1.4 x')).ok, true);
  assert.equal(checkReceiptBytes(Buffer.alloc(0)).ok, false);
  assert.equal(checkReceiptBytes(Buffer.from('plain text file')).ok, false);
  assert.equal(checkReceiptBytes(Buffer.concat([PNG, Buffer.alloc(LEDGER_RECEIPT_MAX_BYTES)])).ok, false);
});

test('receipt attachments: marked or OCR receipts only, a type the ledger takes, lowest id first', () => {
  const a = (id: number, receipt: boolean | null, ocrKind: string | null, mimeType = 'image/png') => ({ id, filename: `${id}`, receipt, ocrKind, mimeType });
  const got = receiptAttachments([a(5, true, null), a(3, null, 'receipt'), a(2, false, 'receipt'), a(1, null, null), a(4, true, null, 'text/html')]);
  assert.deepEqual(got.map(x => x.id), [3, 5]);
});

test('generated receipt: facts only, a PDF with a stable body', async () => {
  const doc = orderReceiptDoc(order({ shippingCost: 4.99 }), [{ qty: 2, name: 'Cable' }]);
  assert.ok(doc.head.includes('Paid with card ending 4242'));
  assert.equal(doc.totals.at(-1)!.cents, 2557);
  assert.equal(centsText(2557), '$25.57');
  const pdf = await buildReceiptPdf(doc, '2026-11-20');
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(checkReceiptBytes(pdf).ok, true);
});
