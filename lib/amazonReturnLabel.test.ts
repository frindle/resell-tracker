import test from 'node:test';
import assert from 'node:assert/strict';
import { validateReturnLabelBody, isReturnTracking, amazonLabelSourceKey, amazonLabelOriginalName, MAX_LABEL_PART_BYTES } from './amazonReturnLabel.ts';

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
