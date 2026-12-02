import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOrderEmail, walmartRefundReason } from './emailParse.ts';
import { planAutoImport, planReturnRefund, refundKey, refundLine, cancelAction, type PlanContext, type RefundableReturn } from './emailAutoImportPlan.ts';
import { dataUnused } from './inboxTriage.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';

const NOW = Date.parse('2026-11-15T20:00:00Z');
const FROM = 'help@walmart.example.com';

const body = (lines: string) => `Hi there,\n${lines}\nOrder #2000000000001\nThanks, the store team`;
const parse = (subject: string, text: string) => parseOrderEmail({ subject, from: FROM, text });

const CANCELLED = body('Your item Acme Desk Lamp was cancelled because it is out of stock. We have refunded $24.50 to your card.');
const UNDELIVERED = body('Your package was lost in transit and never arrived. Refund total: $24.50');
const RETURNED = body('We have received your return and processed your refund of $24.50.');
const UNKNOWN = body('Your refund of $24.50 has been issued to your card.');

function row(subject: string, text: string, over: Partial<ParsedEmailOrder> = {}): ParsedEmailOrder {
  const p = parse(subject, text);
  return {
    uid: 'm:r', messageId: '<refund-1@example.com>', subject: p.subject, from: p.from, date: '2026-11-15T19:00:00Z',
    platform: p.platform, kind: p.kind, forwarded: false, orderNumber: p.orderNumber, itemDescription: p.itemDescription,
    cost: p.cost, shippingAddress: '', trackingNumbers: [], recipients: ['sam@orders.example.test'], senders: [FROM], rawSnippet: '',
    ...(p.refund ? { refund: p.refund } : {}), ...(p.cancel ? { cancel: p.cancel } : {}),
    ...over,
  };
}

const ctx = (over: Partial<PlanContext> = {}): PlanContext => ({
  rules: [{ userId: 1, pattern: 'sam@orders.example.test' }],
  onlyUserId: null, knownOrders: () => new Set(['2000000000001']), shippingRules: () => [], now: NOW, ...over,
});

test('parse: a Walmart refund email carries its order number, amount and a reason class', () => {
  const p = parse('Your refund is on its way', CANCELLED);
  assert.equal(p.kind, 'refund');
  assert.equal(p.orderNumber, '2000000000001');
  assert.deepEqual(p.refund, { reason: 'not_delivered_or_cancelled', amount: 24.5, whole: false });
});

test('reason: cancelled, out of stock, undelivered, lost or damaged are not_delivered_or_cancelled', () => {
  for (const t of [
    'Your order was cancelled.', 'The item is out of stock, so we cancelled it.', 'We could not deliver your package.',
    'It was damaged in transit.', 'Your package never arrived.', 'It is being returned to the sender.',
  ]) assert.equal(walmartRefundReason('Your refund', t), 'not_delivered_or_cancelled', t);
});

test('reason: a received or processed return is return', () => {
  for (const t of ['We have received your return.', 'Your return has been processed.', 'Your return was received at our warehouse.'])
    assert.equal(walmartRefundReason('Your refund', t), 'return', t);
});

test('reason: anything else, or both kinds at once, is unknown; a title with "Cancelled" is not a cancel', () => {
  assert.equal(walmartRefundReason('Your refund', 'Your refund of $5.00 was issued.'), 'unknown');
  assert.equal(walmartRefundReason('Your refund', 'The item was cancelled. We have received your return.'), 'unknown');
  assert.equal(walmartRefundReason('Your refund', 'Refund for Noise Cancelled Headphones: $5.00'), 'unknown');
});

test('parse: Amazon refund mail gets no refund payload, and an undeliverable one is still a cancel', () => {
  const amz = parseOrderEmail({ subject: 'Refund issued for Widget', from: 'returns@amazon.example.com', text: 'Order 111-2223334-4445556. Your refund of $20.58. The package is being returned to us by the carrier.' });
  assert.equal(amz.platform, 'Amazon');
  assert.equal(amz.kind, 'cancelled');
  assert.equal(amz.refund, undefined);
  assert.equal(amz.cancel?.undeliverable, true);
  const plain = parseOrderEmail({ subject: 'Your refund', from: 'returns@amazon.example.com', text: 'Order 111-2223334-4445556. Refund of $20.58.' });
  assert.equal(plain.kind, 'refund');
  assert.equal(plain.refund, undefined);
});

test('plan: not_delivered_or_cancelled for a known order becomes a cancel, whole or partial by the existing cancelAction', () => {
  const plan = planAutoImport([row('Your refund is on its way', CANCELLED)], ctx());
  assert.deepEqual(plan.held, []);
  assert.equal(plan.cancels.length, 1);
  const c = plan.cancels[0];
  assert.deepEqual([c.order, c.amount, c.refund, c.userId], ['2000000000001', 24.5, true, 1]);
  assert.equal(cancelAction(c, { id: 5, cost: 24.5, cancelled: false, locked: false }), 'cancel');
  assert.equal(cancelAction(c, { id: 5, cost: 60, cancelled: false, locked: false }), 'partial-cancel');
  assert.equal(cancelAction(c, { id: 5, cost: 24.5, cancelled: true, locked: false }), 'already-cancelled');
});

test('plan: an undelivered package is also a cancel', () => {
  const plan = planAutoImport([row('Your refund is on its way', UNDELIVERED)], ctx());
  assert.equal(plan.cancels.length, 1);
  assert.equal(plan.refunds.length, 0);
});

test('plan: a return refund goes to refunds, with the email date and message id', () => {
  const plan = planAutoImport([row('Your refund is on its way', RETURNED)], ctx());
  assert.deepEqual(plan.held, []);
  assert.equal(plan.cancels.length, 0);
  assert.deepEqual(plan.refunds.map(r => [r.id, r.messageId, r.order, r.amount, r.date, r.userId]), [['m:r', '<refund-1@example.com>', '2000000000001', 24.5, '2026-11-15T19:00:00Z', 1]]);
});

test('plan: unknown reason, no order number, or no matching order is held as needs-review with its class', () => {
  const unknown = row('Your refund is on its way', UNKNOWN);
  const noNumber = row('Your refund is on its way', 'We cancelled your item. Refund $5.00.', { uid: 'm:n', orderNumber: '' });
  const noOrder = row('Your refund is on its way', CANCELLED, { uid: 'm:o' });
  const plan = planAutoImport([unknown, noNumber, noOrder], ctx({ knownOrders: () => new Set() }));
  assert.deepEqual(plan.held.map(h => [h.id, h.reason, h.kind, h.refund]), [
    ['m:r', 'needs-review', 'refund', 'unknown'], ['m:n', 'needs-review', 'refund', 'not_delivered_or_cancelled'], ['m:o', 'needs-review', 'refund', 'not_delivered_or_cancelled'],
  ]);
  assert.equal(plan.cancels.length + plan.refunds.length, 0);
});

test('plan: an Amazon refund with no payload is still held as needs-review', () => {
  const amz = row('Your refund', 'Refund $5.00', { platform: 'Amazon', orderNumber: '111-2223334-4445556', refund: undefined });
  const plan = planAutoImport([amz], ctx({ knownOrders: () => new Set(['11122233344445556']) }));
  assert.deepEqual(plan.held.map(h => [h.reason, h.refund]), [['needs-review', undefined]]);
});

const ret = (over: Partial<RefundableReturn> & { id: number }): RefundableReturn => ({ status: 'requested', refundAmount: null, externalKey: null, notes: null, ...over });
const R = { messageId: '<refund-1@example.com>', amount: 24.5 };

test('return refund: one open return is marked refunded and notes carry the key', () => {
  for (const status of ['requested', 'in_transit', 'received']) {
    const p = planReturnRefund(R, [ret({ id: 3, status }), ret({ id: 4, status: 'refunded' })]);
    assert.deepEqual(p, { kind: 'mark', id: 3, notes: refundKey(R.messageId) });
  }
  const withNotes = planReturnRefund(R, [ret({ id: 3, notes: 'label printed' })]);
  assert.equal(withNotes.kind === 'mark' && withNotes.notes, `label printed\n${refundKey(R.messageId)}`);
});

test('return refund: no open return creates a refunded one', () => {
  assert.deepEqual(planReturnRefund(R, []), { kind: 'create' });
  assert.deepEqual(planReturnRefund(R, [ret({ id: 4, status: 'refunded' }), ret({ id: 5, status: 'rejected' })]), { kind: 'create' });
});

test('return refund: reading the same email again does nothing, after a create or after a mark', () => {
  const key = refundKey(R.messageId);
  assert.deepEqual(planReturnRefund(R, [ret({ id: 9, status: 'refunded', externalKey: key })]), { kind: 'noop' });
  assert.deepEqual(planReturnRefund(R, [ret({ id: 3, status: 'refunded', notes: `x\n${key}` })]), { kind: 'noop' });
  assert.notEqual(refundKey('<other@example.com>'), key);
  assert.match(key, /^email-refund:[0-9a-f]{16}$/);
});

test('return refund: two open returns need the amount to single one out, else held; no amount is held', () => {
  const two = [ret({ id: 3 }), ret({ id: 4 })];
  assert.deepEqual(planReturnRefund(R, two), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(R, [ret({ id: 3, refundAmount: 10 }), ret({ id: 4, refundAmount: 24.5 })]), { kind: 'mark', id: 4, notes: refundKey(R.messageId) });
  assert.deepEqual(planReturnRefund(R, [ret({ id: 3, refundAmount: 24.5 }), ret({ id: 4, refundAmount: 24.5 })]), { kind: 'hold' });
  assert.deepEqual(planReturnRefund({ ...R, amount: 0 }, [ret({ id: 3 })]), { kind: 'hold' });
});

test('log line: enums and ids only, no order number, items or amount', () => {
  const line = refundLine('return', 'return_created', 12, 1);
  assert.equal(line, '[email-refund] platform=Walmart reason=return action=return_created order=12 user=1');
  assert.equal(refundLine('unknown', 'held', undefined, 2), '[email-refund] platform=Walmart reason=unknown action=held order=- user=2');
  for (const t of [CANCELLED, UNDELIVERED, RETURNED]) {
    const l = refundLine(walmartRefundReason('Your refund', t), 'held', null, 1);
    assert.ok(!/2000000000001|24\.50|Desk Lamp/.test(l));
  }
});

test('dataUnused: a Walmart refund the plan acts on is used; an unknown one still goes to triage; no payload stays unused', () => {
  assert.equal(dataUnused(row('Your refund', CANCELLED)), false);
  assert.equal(dataUnused(row('Your refund', RETURNED)), false);
  assert.equal(dataUnused(row('Your refund', UNKNOWN)), true);
  assert.equal(dataUnused(row('Your refund', CANCELLED, { refund: undefined })), true);
});
