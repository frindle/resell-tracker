import test from 'node:test';
import assert from 'node:assert/strict';
import { isPdfAttachment, pickLabelPdfs, labelPdfMeta, labelSourceKey, labelOriginalName, labelSkipReason, sha256, extractLabelPdf } from './walmartLabelPdf.ts';

test('PDFs by type or name; images never', () => {
  assert.equal(isPdfAttachment({ contentType: 'document/pdf', filename: 'a' }), true);
  assert.equal(isPdfAttachment({ contentType: 'application/pdf' }), true);
  assert.equal(isPdfAttachment({ contentType: 'application/octet-stream', filename: 'Label.PDF' }), true);
  assert.equal(isPdfAttachment({ contentType: 'application/octet-stream', filename: 'label.bin' }), false);
  assert.equal(isPdfAttachment({ contentType: 'image/png', filename: 'x.pdf' }), false);
  assert.equal(isPdfAttachment({ contentType: 'image/png', filename: 'logo.png' }), false);
});

test('picks the PDFs in order and names an unnamed one', () => {
  const body = Buffer.from('%PDF-1.4 test');
  const picked = pickLabelPdfs([
    { contentType: 'image/png', filename: 'logo.png', content: Buffer.from('x') },
    { contentType: 'document/pdf', filename: 'a.pdf', content: body },
    { contentType: 'application/pdf', content: body },
  ]);
  assert.deepEqual(labelPdfMeta(picked), [{ filename: 'a.pdf', size: body.length }, { filename: 'label-2.pdf', size: body.length }]);
  assert.deepEqual(pickLabelPdfs(undefined), []);
});

test('source key, original name', () => {
  assert.equal(labelSourceKey('k1', 'a.pdf'), 'email-label:k1:a.pdf');
  assert.equal(labelOriginalName('2000123-45678901'), 'walmart-return-label-2000123-45678901.pdf');
  assert.equal(labelOriginalName('2000123-45678901', 1), 'walmart-return-label-2000123-45678901-2.pdf');
  assert.equal(labelOriginalName(null), 'walmart-return-label-order.pdf');
});

test('skips a label whose key or bytes the order already has', () => {
  const key = labelSourceKey('k1', 'a.pdf');
  const sha = sha256(Buffer.from('%PDF-1.4 test'));
  const rows = [{ sourceKey: null, contentSha256: sha }, { sourceKey: 'other', contentSha256: null }];
  assert.equal(labelSkipReason(rows, key), null);
  assert.equal(labelSkipReason(rows, key, sha), 'content');
  assert.equal(labelSkipReason(rows, key, sha256(Buffer.from('different'))), null);
  assert.equal(labelSkipReason([...rows, { sourceKey: key, contentSha256: null }], key), 'source');
  assert.equal(labelSkipReason([], key, sha), null);
});

test('extracts one attachment from a raw message by name', async () => {
  const pdf = Buffer.from('%PDF-1.4 test');
  const raw = Buffer.from([
    'From: Walmart <help@walmart.example.test>', 'To: sam@orders.example.test', 'Subject: Return label', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"', '',
    '--b1', 'Content-Type: text/plain', '', 'hi',
    '--b1', 'Content-Type: document/pdf; name="a.pdf"', 'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="a.pdf"', '', pdf.toString('base64'),
    '--b1--', '',
  ].join('\r\n'));
  assert.deepEqual(await extractLabelPdf(raw, 'a.pdf'), pdf);
  assert.equal(await extractLabelPdf(raw, 'b.pdf'), null);
});