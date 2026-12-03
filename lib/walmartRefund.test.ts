import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOrderEmail, walmartRefundReason } from './emailParse.ts';
import { partialNoteLine, partialItemNoted } from './cancelReducePlan.ts';
import { planAutoImport, planReturnRefund, refundKey, refundLine, refundNoteText, cancelAction, sameItemName, type PlanContext, type RefundableReturn } from './emailAutoImportPlan.ts';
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
    'It was damaged in transit.', 'Your package never arrived.',
  ]) assert.equal(walmartRefundReason('Your refund', t), 'not_delivered_or_cancelled', t);
});

test('reason: a received or processed return is return', () => {
  for (const t of ['We have received your return.', 'Your return has been processed.', 'Your return was received at our warehouse.'])
    assert.equal(walmartRefundReason('Your refund', t), 'return', t);
});

test('reason: return or pickup wording is never a cancel (it is unknown, so a person looks)', () => {
  for (const t of [
    'Your return was cancelled.', 'We received the item you returned to us.', 'The pickup for your return was cancelled.',
    'Your return could not be picked up.', 'The item is being returned to the sender.', 'Your return request was cancelled by you.',
  ]) assert.notEqual(walmartRefundReason('Your refund', t), 'not_delivered_or_cancelled', t);
  assert.equal(walmartRefundReason('Your refund', 'Your return was cancelled.'), 'unknown');
  // A future or conditional statement is not something that happened.
  assert.equal(walmartRefundReason('Your refund', 'If the item is out of stock we will cancel it.'), 'unknown');
});

test('reason: a started return is not a received one (no word boundary slip)', () => {
  for (const t of [
    'We have received your return request.', "We've received your return request and will email a label.", 'We received your return label request.',
    'Your return request was received.', 'You will get a refund for your return once we receive it.',
  ]) assert.equal(walmartRefundReason('Your refund', t), 'unknown', t);
  assert.equal(walmartRefundReason('Your refund', 'We have received your return.'), 'return');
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
    const p = planReturnRefund(R, [ret({ id: 3, status }), ret({ id: 4, status: 'refunded', refundAmount: 10 })]);
    assert.deepEqual(p, { kind: 'mark', id: 3, notes: refundKey(R.messageId) });
  }
  const withNotes = planReturnRefund(R, [ret({ id: 3, notes: 'label printed' })]);
  assert.equal(withNotes.kind === 'mark' && withNotes.notes, `label printed\n${refundKey(R.messageId)}`);
});

test('return refund: no open return creates a refunded one', () => {
  assert.deepEqual(planReturnRefund(R, []), { kind: 'create' });
  assert.deepEqual(planReturnRefund(R, [ret({ id: 5, status: 'cancelled' })]), { kind: 'create' }, 'a cancelled return holds nothing');
});

test('return refund: a rejected return still holds its units, so no new return is made: held', () => {
  assert.deepEqual(planReturnRefund(R, [ret({ id: 5, status: 'rejected' })]), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(R, [ret({ id: 5, status: 'cancelled' }), ret({ id: 6, status: 'rejected' })]), { kind: 'hold' });
});

test('return refund: a new return is one unit, so it is made only on a one-unit order; more units are held', () => {
  assert.deepEqual(planReturnRefund({ ...R, amount: 150 }, [], 3), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(R, [], 2), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(R, [], 1), { kind: 'create' });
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

test('double refund: "received your return" then "Refund for your return" records one refund', () => {
  const first = { messageId: '<return-received@example.com>', amount: 24.5, item: 'Acme Desk Lamp' };
  const second = { messageId: '<refund-issued@example.com>', amount: 24.5 };
  const rows: RefundableReturn[] = [];
  const p1 = planReturnRefund(first, rows);
  assert.deepEqual(p1, { kind: 'create' });
  rows.push(ret({ id: 1, status: 'refunded', refundAmount: 24.5, externalKey: refundKey(first.messageId), itemName: 'Acme Desk Lamp' }));
  assert.deepEqual(planReturnRefund(second, rows, 1, 24.5), { kind: 'duplicate' });
  // The same item with another figure may be a real second refund: held for a person, never dropped.
  assert.deepEqual(planReturnRefund({ ...second, amount: 20, item: 'acme desk lamp' }, rows), { kind: 'hold' });
  assert.deepEqual(planReturnRefund({ ...second, amount: 9.99, item: 'Other Thing' }, rows), { kind: 'hold' });
  // A refunded return with no recorded amount or item can't be told apart: held, never a second row.
  assert.deepEqual(planReturnRefund(second, [ret({ id: 4, status: 'refunded' })]), { kind: 'hold' });
});

test('partial cancel: the item-cancelled email and the later refund email are one cancel (per item, not per day, amount or units)', () => {
  const notes = partialNoteLine('2026-11-10', 1, 'Acme Desk Lamp', 0);
  assert.equal(partialItemNoted(notes, 'Acme Desk Lamp'), true);
  // The refund email: another day, an amount.
  assert.notEqual(partialNoteLine('2026-11-12', 1, 'Acme Desk Lamp', 24.5), notes);
  assert.equal(partialItemNoted(`other\n${notes}`, 'Acme Desk Lamp'), true);
  assert.equal(partialItemNoted(partialNoteLine('2026-11-12', 1, 'Acme Desk Lamp', 24.5), 'Acme Desk Lamp'), true);
  // "Acme Desk Lamp (x2)" cancelled notes 2 units; the refund naming "Acme Desk Lamp" reads as 1: still the same cancel.
  assert.equal(partialItemNoted(partialNoteLine('2026-11-10', 2, 'Acme Desk Lamp', 49), 'Acme Desk Lamp'), true);
  assert.equal(partialItemNoted(partialNoteLine('2026-11-10', 12, 'Acme Desk Lamp', 0), 'Acme Desk Lamp'), true);
  assert.equal(partialItemNoted('Partial cancel 2026-11-10: 3× Acme Desk Lamp undeliverable. Order cost not changed: fix it', 'Acme Desk Lamp'), true);
  // Another item, or a longer name that merely starts the same, is a different cancel.
  assert.equal(partialItemNoted(notes, 'Acme Desk Mat'), false);
  assert.equal(partialItemNoted(partialNoteLine('2026-11-10', 1, 'Acme Desk Lamp Deluxe', 0), 'Acme Desk Lamp'), false);
  assert.equal(partialItemNoted(partialNoteLine('2026-11-10', 2, 'Acme Desk Lamp Deluxe', 0), 'Acme Desk Lamp'), false);
  // A note that is not a partial cancel, or no name at all, is never a match.
  assert.equal(partialItemNoted('Called them: 2× Acme Desk Lamp, ok', 'Acme Desk Lamp'), false);
  assert.equal(partialItemNoted(notes, '  '), false);
  assert.equal(partialItemNoted(null, 'Acme Desk Lamp'), false);
});

test('partial cancel: a refund email\'s note says so, and only it stops a later cancel email for the item', () => {
  const fromRefund = partialNoteLine('2026-11-12', 1, 'Acme Desk Lamp', 24.5, true);
  assert.equal(fromRefund, 'Partial cancel 2026-11-12 (refund email): 1× Acme Desk Lamp, $24.50 cancelled. Order cost not changed: fix it');
  assert.equal(partialItemNoted(fromRefund, 'Acme Desk Lamp'), true, 'a refund email after it is the same cancel');
  assert.equal(partialItemNoted(fromRefund, 'Acme Desk Lamp', true), true, 'a cancel email after it may be the same cancel');
  // A cancel email's note: a second, distinct cancel email for the item is a real second cancel.
  assert.equal(partialItemNoted(partialNoteLine('2026-11-23', 1, 'Acme Desk Lamp', 25), 'Acme Desk Lamp', true), false);
  assert.equal(partialItemNoted(partialNoteLine('2026-11-23', 1, 'Acme Desk Lamp', 25), 'Acme Desk Lamp'), true);
});

test('same item name: brand, colour, size and filler words are set aside; every word of the shorter name must match', () => {
  // One shared brand or colour word is not the same item.
  assert.equal(sameItemName('Apple Watch SE 40mm', 'Apple AirPods Pro 2'), false);
  assert.equal(sameItemName('Acme Kettle Black', 'Zephyr Desk Fan Black'), false);
  assert.equal(sameItemName('Acme Kettle Black', 'Acme Desk Fan Black'), false);
  assert.equal(sameItemName('Acme Desk Lamp', 'Acme Desk Fan'), false, 'the brand is no match');
  assert.equal(sameItemName('Acme Lamp Midnight Black', 'Acme Fan Midnight Black'), false, 'colours are no match');
  assert.equal(sameItemName('Acme Lamp, Large, 12 inch', 'Acme Fan, Large, 12 inch'), false, 'sizes are no match');
  assert.equal(sameItemName('Acme Lamp 2qt 1500w', 'Acme Fan 2qt 1500w'), false, 'measures are no match');
  // Word order, sizes, counts and the deal label's filler don't matter.
  assert.equal(sameItemName('Acme Electric Kettle 2qt', 'Acme 2qt Kettle, Electric'), true);
  assert.equal(sameItemName('Acme Kettle deal', 'Acme Kettle 2qt (x2)'), true);
  // A name left with nothing distinctive can't be told apart: not the same.
  assert.equal(sameItemName('Apple', 'Apple Watch'), false);
  assert.equal(sameItemName('Acme Black', 'Acme White'), false);
  // Only one distinctive word of three shared: not the same.
  assert.equal(sameItemName('Acme Desk Lamp Shade', 'Acme Floor Lamp Base'), false);
  // Most words shared, one not: not the same.
  assert.equal(sameItemName('Acme Desk Lamp Shade', 'Acme Desk Lamp Base'), false);
  // No name to compare.
  assert.equal(sameItemName('Walmart order item (x2)', 'Acme Kettle'), null);
  assert.equal(sameItemName(null, 'Acme Kettle'), null);
});

test('same item name: model numbers count, so one model is not another of the same line', () => {
  assert.equal(sameItemName('Apple iPad Air 11-inch (M2) Wi-Fi 128GB', 'Apple iPad Pro 11-inch (M4) Wi-Fi 256GB'), false);
  assert.equal(sameItemName('Apple AirPods Pro 2', 'Apple AirPods 4'), false);
  assert.equal(sameItemName('Apple Watch Series 10 GPS 42mm', 'Apple Watch SE GPS 40mm'), false);
  assert.equal(sameItemName('Apple Watch Series 10 GPS 42mm', 'Apple Watch Series 9 GPS 42mm'), false);
  // Colour, size and measure are set aside even when only one side has them, or they differ.
  assert.equal(sameItemName('Acme Kettle Black', 'Acme Electric Kettle 2qt'), true);
  assert.equal(sameItemName('Acme Kettle, Large', 'Acme Electric Kettle'), true);
  assert.equal(sameItemName('Acme Kettle 2qt', 'Acme Electric Kettle 3qt'), true);
  // The same model, said another way or with more detail on one side: the same.
  assert.equal(sameItemName('Apple AirPods Pro (2nd Generation)', 'Apple AirPods Pro 2'), true);
  assert.equal(sameItemName('Apple AirPods Pro (2nd Generation)', 'Apple AirPods Pro (3rd Generation)'), false, 'the generation is the model');
  assert.equal(sameItemName('Apple Watch Series 10 GPS 42mm Black', 'Apple Watch Series 10 42mm'), true);
  assert.equal(sameItemName('Apple iPad Air M2', 'Apple iPad Air 11-inch (M2) Wi-Fi 128GB'), true);
});

test('a single open return is marked only by a refund naming the same item', () => {
  const e = { messageId: '<refund-9@example.com>', amount: 25, item: 'Apple AirPods Pro 2' };
  const mark = (id: number) => ({ kind: 'mark', id, notes: refundKey(e.messageId) });
  assert.deepEqual(planReturnRefund(e, [ret({ id: 2, itemName: 'Apple Watch SE 40mm' })]), { kind: 'hold' });
  assert.deepEqual(planReturnRefund({ ...e, item: 'Zephyr Desk Fan Black' }, [ret({ id: 2, itemName: 'Acme Kettle Black' })]), { kind: 'hold' });
  assert.deepEqual(planReturnRefund({ ...e, item: 'Acme 2qt Kettle, Electric' }, [ret({ id: 2, itemName: 'Acme Electric Kettle 2qt' })]), mark(2));
});

test('an open return and a refunded return with no amount: held, never marked (the email may be that refund\'s)', () => {
  const e = { messageId: '<refund-10@example.com>', amount: 25, item: 'Acme Desk Lamp' };
  const open = ret({ id: 2, itemName: 'Acme Desk Lamp' });
  assert.deepEqual(planReturnRefund(e, [ret({ id: 1, status: 'refunded', itemName: 'Acme Desk Lamp' }), open], 2), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(e, [ret({ id: 1, status: 'refunded', refundAmount: 30, itemName: 'Acme Desk Lamp' }), open], 2),
    { kind: 'mark', id: 2, notes: refundKey(e.messageId) });
});

test('refund note text: tracker ids and the amount only', () => {
  const t = refundNoteText([{ orderId: 7, amount: 24.5, created: true }, { orderId: 8, amount: 5, created: false }]);
  assert.equal(t, 'Walmart return refund of $24.50 recorded as a new return for order #7.\nWalmart return refund of $5.00 marked on the open return for order #8.');
});

test('refund log line: a duplicate is its own action', () => {
  assert.equal(refundLine('return', 'duplicate', 3, 1), '[email-refund] platform=Walmart reason=return action=duplicate order=3 user=1');
});

test('a Walmart refund row stays a triage candidate when the plan holds it (nothing else records it)', () => {
  assert.equal(dataUnused(row('Your refund', CANCELLED)), true);
  assert.equal(dataUnused(row('Your refund', RETURNED)), true);
});

test('second refund: same amount on an order with more units than refunded returns is held, not a duplicate', () => {
  const a = ret({ id: 1, status: 'refunded', refundAmount: 25, quantity: 1, itemName: 'Acme Desk Lamp' });
  const e = { messageId: '<refund-2@example.com>', amount: 25, item: 'Acme Desk Lamp' };
  assert.deepEqual(planReturnRefund(e, [a], 2, 50), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(e, [a], 1, 25), { kind: 'duplicate' });
  assert.deepEqual(planReturnRefund(e, [a, ret({ id: 2, status: 'refunded', refundAmount: 25, quantity: 1 })], 2, 50), { kind: 'duplicate' });
  // A refunded return that covers two units covers the order of two (its $25 was the whole $25 order).
  assert.deepEqual(planReturnRefund(e, [ret({ id: 1, status: 'refunded', refundAmount: 25, quantity: 2 })], 2, 25), { kind: 'duplicate' });
  // Different amount on a fully covered order: held.
  assert.deepEqual(planReturnRefund({ ...e, amount: 30 }, [a], 1, 25), { kind: 'hold' });
});

test('second refund: the same amount is a duplicate only when the refunds recorded and this one exceed the order cost by more than a dollar', () => {
  const e = { messageId: '<refund-7@example.com>', amount: 25, item: 'Acme Desk Lamp' };
  // Two $25 refunds on one 2-unit return of a $50 order: both real. Held, never deleted.
  const both = ret({ id: 1, status: 'refunded', refundAmount: 25, quantity: 2 });
  assert.deepEqual(planReturnRefund(e, [both], 2, 50), { kind: 'hold' });
  // An unlinked $50 order (one unit) with a $25 refund recorded: a second $25 may be real.
  const one = ret({ id: 1, status: 'refunded', refundAmount: 25, quantity: 1 });
  assert.deepEqual(planReturnRefund(e, [one], 1, 50), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(e, [one], 1, 48.99), { kind: 'duplicate' }, '$50 recorded on a $48.99 order: the same refund again');
  assert.deepEqual(planReturnRefund(e, [one], 1, 49), { kind: 'hold' }, 'a dollar over is not more than a dollar over');
  assert.deepEqual(planReturnRefund(e, [one], 1, 49.99), { kind: 'hold' }, 'a cent over may be tax rounding on a real refund');
  // Tax rounded per unit: two real $25.01 refunds on a $50.01 order. The second is held, never deleted.
  const taxed = ret({ id: 1, status: 'refunded', refundAmount: 25.01, quantity: 1 });
  assert.deepEqual(planReturnRefund({ ...e, amount: 25.01 }, [taxed], 1, 50.01), { kind: 'hold' });
  // Past the cost but not every unit refunded: still held.
  assert.deepEqual(planReturnRefund(e, [one], 2, 40), { kind: 'hold' });
  // No cost to go on: never a duplicate.
  assert.deepEqual(planReturnRefund(e, [one], 1), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(e, [one], 1, 0), { kind: 'hold' });
});

test('duplicate amount tolerance: under half a cent is the same amount, a cent is not', () => {
  const a = ret({ id: 1, status: 'refunded', refundAmount: 25, quantity: 1 });
  const e = { messageId: '<refund-2@example.com>', amount: 25.004 };
  assert.deepEqual(planReturnRefund(e, [a], 1, 25), { kind: 'duplicate' });
  assert.deepEqual(planReturnRefund({ ...e, amount: 25.006 }, [a], 1, 25), { kind: 'hold' });
  assert.deepEqual(planReturnRefund({ ...e, amount: 24.996 }, [a], 1, 25), { kind: 'duplicate' });
  assert.deepEqual(planReturnRefund({ ...e, amount: 24.99 }, [a], 1, 25), { kind: 'hold' });
  // The same tolerance picks among open returns.
  assert.deepEqual(planReturnRefund(e, [ret({ id: 3, refundAmount: 25.004 }), ret({ id: 4, refundAmount: 10 })]), { kind: 'mark', id: 3, notes: refundKey(e.messageId) });
});

test('no double refund, no lost refund: a refunded return with this amount and an open return is held, never a duplicate or a mark', () => {
  const a = ret({ id: 1, status: 'refunded', refundAmount: 25, itemName: 'Acme Desk Lamp' });
  const b = ret({ id: 2, status: 'requested', itemName: 'Acme Desk Lamp' });
  const e = { messageId: '<refund-2@example.com>', amount: 25, item: 'Acme Desk Lamp' };
  // 2 units, A refunded $25, B open with no expected amount: this may be B's own $25 refund. Dropping it would lose it.
  assert.deepEqual(planReturnRefund(e, [a, b], 2), { kind: 'hold' });
  assert.deepEqual(planReturnRefund({ ...e, item: undefined }, [a, b], 2), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(e, [a, ret({ id: 2, itemName: null })], 2), { kind: 'hold' });
  // ... it may also be a repeat of A's email whose item is named differently from A's deal label: marking B would refund twice.
  const deal = ret({ id: 1, status: 'refunded', refundAmount: 25, itemName: 'Acme Kettle deal' });
  assert.deepEqual(planReturnRefund({ ...e, item: 'Acme Kettle 2qt' }, [deal, ret({ id: 2, itemName: 'Acme Kettle deal' })], 2), { kind: 'hold' });
  assert.deepEqual(planReturnRefund({ ...e, item: 'Other Thing' }, [a, b], 2), { kind: 'hold' });
  // The open return expects this very amount: can't be told apart, so a person decides.
  assert.deepEqual(planReturnRefund(e, [a, ret({ id: 2, refundAmount: 25 })], 2), { kind: 'hold' });
  // Another figure is a refund of the open return.
  assert.deepEqual(planReturnRefund({ ...e, amount: 30 }, [a, b], 2), { kind: 'mark', id: 2, notes: refundKey(e.messageId) });
});

test('the open return picked must not name another item', () => {
  const e = { messageId: '<refund-3@example.com>', amount: 25, item: 'Acme Kettle 2qt (x2)' };
  // The deal label and Walmart's product title match once brand, size and count are set aside: the same item.
  assert.deepEqual(planReturnRefund(e, [ret({ id: 2, itemName: 'Acme Kettle deal' })]), { kind: 'mark', id: 2, notes: refundKey(e.messageId) });
  // No word in common: another item. A person decides.
  assert.deepEqual(planReturnRefund(e, [ret({ id: 2, itemName: 'Zephyr Desk Fan' })]), { kind: 'hold' });
  assert.deepEqual(planReturnRefund(e, [ret({ id: 3, refundAmount: 25, itemName: 'Zephyr Desk Fan' }), ret({ id: 4, refundAmount: 10 })]), { kind: 'hold' });
  // A name of filler words and counts only can't be compared, so it never blocks the mark; two names with other words are compared.
  assert.deepEqual(planReturnRefund({ ...e, item: 'Walmart order item (x2)' }, [ret({ id: 2, itemName: 'Acme Kettle' })]), { kind: 'mark', id: 2, notes: refundKey(e.messageId) });
  // A bare number may be the model, so it is a name: compared, and here not the same.
  assert.deepEqual(planReturnRefund({ ...e, item: 'Walmart item 128 (x12)' }, [ret({ id: 2, itemName: 'Acme Kettle' })]), { kind: 'hold' });
  assert.deepEqual(planReturnRefund({ ...e, item: 'The Deal Pack 2' }, [ret({ id: 2, itemName: 'The Fan Pack 2' })]), { kind: 'mark', id: 2, notes: refundKey(e.messageId) });
  assert.deepEqual(planReturnRefund({ ...e, item: 'Lamp Set' }, [ret({ id: 2, itemName: 'Fan Set' })]), { kind: 'hold' });
  // No name on either side: nothing to compare, the one open return is it.
  assert.deepEqual(planReturnRefund({ ...e, item: undefined }, [ret({ id: 2, itemName: 'Zephyr Desk Fan' })]), { kind: 'mark', id: 2, notes: refundKey(e.messageId) });
  assert.deepEqual(planReturnRefund(e, [ret({ id: 2, itemName: null })]), { kind: 'mark', id: 2, notes: refundKey(e.messageId) });
});

test('plan: an unknown-reason refund for a KNOWN order is held, not cancelled or recorded', () => {
  const plan = planAutoImport([row('Your refund is on its way', UNKNOWN)], ctx());
  assert.deepEqual(plan.held.map(h => [h.id, h.reason, h.kind, h.refund]), [['m:r', 'needs-review', 'refund', 'unknown']]);
  assert.equal(plan.cancels.length + plan.refunds.length, 0);
});

test('reason: a sentence about a pickup with no other return wording is not a cancel', () => {
  for (const t of ['The pickup was cancelled.', 'Your package was picked up and the order was cancelled.'])
    assert.equal(walmartRefundReason('Your refund', t), 'unknown', t);
  assert.equal(walmartRefundReason('Your refund', 'The order was cancelled.'), 'not_delivered_or_cancelled');
});
