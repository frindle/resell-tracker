import test from 'node:test';
import assert from 'node:assert/strict';
import { labelSkipReason } from './walmartLabelPdf.ts';
import { validateReturnLabelBody, isReturnTracking, amazonLabelSourceKey, amazonLabelOriginalName, amazonQrSourceKey, amazonQrPdfOriginalName, amazonQrImageOriginalName, MAX_LABEL_PART_BYTES, MAX_PAGE_PDF_BYTES } from './amazonReturnLabel.ts';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]).toString('base64');
const ok = (over: Record<string, unknown> = {}) => ({ orderId: 7, store: 'amazon', rmaId: 'QxTestAbcRRMA', parts: [{ role: 'label', data: PNG }], ...over });
const error = (body: unknown) => { const r = validateReturnLabelBody(body); return r.ok ? null : r.error; };

test('a good request passes and decodes the parts', () => {
  const r = validateReturnLabelBody(ok({ returnTracking: ' 1z999aa10123456784 ' }));
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.orderId, 7);
    assert.equal(r.value.parts[0].role, 'label');
    assert.equal(r.value.parts[0].bytes.length, 10);
    assert.equal(r.value.returnTracking, '1Z999AA10123456784');
  }
});

test('each 400 reason', () => {
  assert.match(error(null) ?? '', /orderId/);
  assert.match(error(ok({ orderId: '7' })) ?? '', /orderId/);
  assert.match(error(ok({ store: 'walmart' })) ?? '', /store/);
  assert.match(error(ok({ rmaId: 'a b' })) ?? '', /rmaId/);
  assert.match(error(ok({ rmaId: 'abc' })) ?? '', /rmaId/);
  assert.match(error(ok({ parts: [] })) ?? '', /parts/);
  assert.match(error(ok({ parts: Array(7).fill({ role: 'label', data: PNG }) })) ?? '', /parts/);
  assert.match(error(ok({ parts: [{ role: 'photo', data: PNG }] })) ?? '', /role/);
  assert.match(error(ok({ parts: [{ role: 'label', data: 5 }] })) ?? '', /base64/);
  assert.match(error(ok({ parts: [{ role: 'label', data: '' }] })) ?? '', /empty/);
  assert.match(error(ok({ parts: [{ role: 'label', data: Buffer.from('%PDF-1.4 x').toString('base64') }] })) ?? '', /GIF, PNG or JPEG/);
  assert.match(error(ok({ parts: [{ role: 'slip', data: PNG }] })) ?? '', /label part/);
});

test('a part over 5 MB is too large', () => {
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(MAX_LABEL_PART_BYTES)]).toString('base64');
  assert.match(error(ok({ parts: [{ role: 'label', data: big }] })) ?? '', /too large/);
});

test('tracking that does not look like a return label is dropped, not an error', () => {
  const r = validateReturnLabelBody(ok({ returnTracking: 'hello' }));
  assert.ok(r.ok && r.value.returnTracking === null);
  assert.equal(isReturnTracking('1Z999AA10123456784'), true);
  assert.equal(isReturnTracking('123456789012'), true);
  assert.equal(isReturnTracking('12345678901'), false);
});

test('source key and file name', () => {
  assert.equal(amazonLabelSourceKey('QxTestAbcRRMA'), 'return-label:amazon:QxTestAbcRRMA');
  assert.equal(amazonLabelOriginalName('111-0000001-0000002'), 'amazon-return-label-111-0000001-0000002.pdf');
  assert.equal(amazonLabelOriginalName(null), 'amazon-return-label-order.pdf');
});

const PDF = Buffer.from('%PDF-1.4\n%fake').toString('base64');

test('a QR drop-off body: qr image alone, or with the page PDF', () => {
  const only = validateReturnLabelBody(ok({ parts: [{ role: 'qr', data: PNG }] }));
  assert.ok(only.ok);
  if (only.ok) { assert.equal(only.value.kind, 'qr'); assert.equal(only.value.qr?.length, 10); assert.equal(only.value.page, null); assert.deepEqual(only.value.parts, []); }
  const both = validateReturnLabelBody(ok({ parts: [{ role: 'page', data: PDF }, { role: 'qr', data: PNG }] }));
  assert.ok(both.ok);
  if (both.ok) { assert.equal(both.value.kind, 'qr'); assert.ok(both.value.page && both.value.qr); }
});

test('a label body stays kind label', () => {
  const r = validateReturnLabelBody(ok());
  assert.ok(r.ok && r.value.kind === 'label' && r.value.qr === null && r.value.page === null);
});

test('a page-only body is a QR drop-off (the QR image was on a host the plan does not list)', () => {
  const r = validateReturnLabelBody(ok({ parts: [{ role: 'page', data: PDF }] }));
  assert.ok(r.ok && r.value.kind === 'qr' && r.value.qr === null && r.value.page?.length);
});

test('QR body refusals', () => {
  assert.match(error(ok({ parts: [{ role: 'qr', data: PDF }] })) ?? '', /qr part is not/);
  assert.match(error(ok({ parts: [{ role: 'qr', data: PNG }, { role: 'page', data: PNG }] })) ?? '', /not a PDF/);
  assert.match(error(ok({ parts: [{ role: 'qr', data: PNG }, { role: 'label', data: PNG }] })) ?? '', /mixed/);
  assert.match(error(ok({ parts: [{ role: 'qr', data: PNG }, { role: 'qr', data: PNG }] })) ?? '', /only one qr/);
  assert.match(error(ok({ parts: [{ role: 'qr', data: PNG }, { role: 'page', data: PDF }, { role: 'page', data: PDF }] })) ?? '', /only one page/);
  assert.match(error(ok({ parts: [{ role: 'qr', data: '' }] })) ?? '', /empty/);
  assert.match(error(ok({ parts: [{ role: 'qr', data: 7 }] })) ?? '', /base64/);
});

test('QR size caps: qr 5 MB, page PDF 15 MB', () => {
  const bigQr = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(MAX_LABEL_PART_BYTES)]).toString('base64');
  assert.match(error(ok({ parts: [{ role: 'qr', data: bigQr }] })) ?? '', /too large/);
  const bigPdf = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(MAX_PAGE_PDF_BYTES)]).toString('base64');
  assert.match(error(ok({ parts: [{ role: 'qr', data: PNG }, { role: 'page', data: bigPdf }] })) ?? '', /too large/);
  const midPdf = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(8 * 1024 * 1024)]).toString('base64');
  assert.ok(validateReturnLabelBody(ok({ parts: [{ role: 'qr', data: PNG }, { role: 'page', data: midPdf }] })).ok);
});

test('QR names and keys: distinct per attachment', () => {
  assert.equal(amazonQrSourceKey('QxTestAbcRRMA'), 'return-label:amazon:QxTestAbcRRMA:qr');
  assert.equal(amazonQrPdfOriginalName('111-0000001-0000002'), 'Amazon return 111-0000001-0000002 - QR drop-off.pdf');
  assert.equal(amazonQrImageOriginalName('111-0000001-0000002'), 'Amazon return 111-0000001-0000002 - QR code.png');
  assert.equal(amazonQrImageOriginalName(null, 'jpg'), 'Amazon return order - QR code.jpg');
});

test('retry dedupe: the page and the QR each skip on their own key, never on each other', () => {
  const pageKey = amazonLabelSourceKey('QxTestAbcRRMA');
  const qrKey = amazonQrSourceKey('QxTestAbcRRMA');
  const onlyPage = [{ sourceKey: pageKey, contentSha256: 'a' }];
  assert.equal(labelSkipReason(onlyPage, pageKey), 'source');
  assert.equal(labelSkipReason(onlyPage, qrKey, 'b'), null);
  const both = [...onlyPage, { sourceKey: qrKey, contentSha256: 'b' }];
  assert.equal(labelSkipReason(both, qrKey), 'source');
  assert.equal(labelSkipReason(both, 'other-key', 'b'), 'content');
});
