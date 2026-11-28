import test from 'node:test';
import assert from 'node:assert/strict';
import {
  labelSubmitMode, isTicketKey, isLabelSourceKey, labelRef, labelMessage, chatHasRef, planLabel, pdfProblem,
  buildLabelForm, labelUploadName, MAX_LABEL_BYTES, type LabelAttachment,
} from './bgTicketLabel.ts';

const KEY = '11111111-2222-4333-8444-555555555555';
const att = (over: Partial<LabelAttachment> = {}): LabelAttachment => ({
  id: 1, filename: 'f.pdf', mimeType: 'application/pdf', sourceKey: 'return-label:amazon:rma1', contentSha256: null, ...over,
});

test('mode: off unless shadow or on', () => {
  assert.equal(labelSubmitMode(undefined), 'off');
  assert.equal(labelSubmitMode(''), 'off');
  assert.equal(labelSubmitMode('yes'), 'off');
  assert.equal(labelSubmitMode('shadow'), 'shadow');
  assert.equal(labelSubmitMode(' ON '), 'on');
});

test('ticket key must be a uuid', () => {
  assert.equal(isTicketKey(KEY), true);
  assert.equal(isTicketKey('T-123456'), false);
  assert.equal(isTicketKey(null), false);
});

test('label source keys: Amazon and Walmart', () => {
  assert.equal(isLabelSourceKey('return-label:amazon:rma1'), true);
  assert.equal(isLabelSourceKey('email-label:k1:a.pdf'), true);
  assert.equal(isLabelSourceKey('photo:1'), false);
  assert.equal(isLabelSourceKey(null), false);
});

test('ref and message', () => {
  assert.equal(labelRef('AB12CD34EF5678'), 'ab12cd34ef');
  assert.equal(labelMessage('ab12cd34ef'), 'Return label attached (ref ab12cd34ef)');
});

test('chatHasRef finds the ref only', () => {
  const msgs = [{ chat_message: 'hello' }, { chat_message: labelMessage('ab12cd34ef') }, {}];
  assert.equal(chatHasRef(msgs, 'ab12cd34ef'), true);
  assert.equal(chatHasRef(msgs, 'ffffffffff'), false);
  assert.equal(chatHasRef(msgs, ''), false);
});

test('planner: reasons and the one label', () => {
  const base = { returnId: 1, orderId: 42, supportId: KEY };
  assert.deepEqual(planLabel({ ...base, supportId: 'T-99', attachments: [att()] }), { kind: 'skip', reason: 'ticket-id-not-key' });
  assert.deepEqual(planLabel({ ...base, attachments: [] }), { kind: 'skip', reason: 'no-label' });
  assert.deepEqual(planLabel({ ...base, attachments: [att({ sourceKey: null }), att({ mimeType: 'image/png' })] }), { kind: 'skip', reason: 'no-label' });
  assert.deepEqual(planLabel({ ...base, attachments: [att({ id: 1 }), att({ id: 2, sourceKey: 'email-label:k:a.pdf' })] }), { kind: 'skip', reason: 'several-labels' });
  const one = att({ id: 3 });
  assert.deepEqual(planLabel({ ...base, attachments: [one, att({ id: 4, sourceKey: 'other' })] }), { kind: 'consider', attachment: one });
});

test('pdfProblem', () => {
  assert.equal(pdfProblem(null), 'file-missing');
  assert.equal(pdfProblem(Buffer.alloc(0)), 'file-missing');
  assert.equal(pdfProblem(Buffer.from('<html>')), 'not-pdf');
  assert.equal(pdfProblem(Buffer.alloc(MAX_LABEL_BYTES + 1, 0x25)), 'file-too-large');
  assert.equal(pdfProblem(Buffer.from('%PDF-1.4 x')), null);
});

test('multipart body', async () => {
  const f = buildLabelForm(KEY, 42, 'ab12cd34ef', Buffer.from('%PDF-1.4 x'));
  assert.equal(f.get('ticket'), KEY);
  assert.equal(f.get('chat_message'), 'Return label attached (ref ab12cd34ef)');
  assert.equal(f.get('chat_type'), 'FILE');
  assert.equal(f.get('file_url'), 'return-label-42.pdf');
  assert.equal(labelUploadName(42), 'return-label-42.pdf');
  const file = f.get('file_url_new') as File;
  assert.equal(file.type, 'application/pdf');
  assert.equal(file.name, 'return-label-42.pdf');
  assert.equal(await file.text(), '%PDF-1.4 x');
});
