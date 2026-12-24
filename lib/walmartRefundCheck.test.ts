import test from 'node:test';
import assert from 'node:assert/strict';
import { planRefundChecks, refundCheckOrdersOf, REFUND_CHECK_PURPOSE, SHORT_COUNT_PURPOSE } from './walmartRefundCheck.ts';
import { planAutoImport, type PlanContext } from './emailAutoImportPlan.ts';
import { emailKind } from './emailParse.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';

const NOW = Date.parse('2026-11-15T20:00:00Z');
const ORDER = '200012345678901';

function refundEmail(): ParsedEmailOrder {
  return {
    uid: 'm:r', messageId: '<r@test>', subject: 'Refund issued', from: 'help@walmart.com', date: '2026-11-15T19:00:00Z',
    platform: 'Walmart', kind: 'refund', forwarded: false, orderNumber: ORDER, itemDescription: 'Widget',
    cost: 20, shippingAddress: '', trackingNumbers: [], recipients: ['sam@orders.example.test'], senders: ['help@walmart.com'], rawSnippet: '',
    refund: { reason: 'unknown', amount: 20, whole: true },
  } as unknown as ParsedEmailOrder;
}
const ctx = (over: Partial<PlanContext> = {}): PlanContext => ({
  rules: [{ userId: 1, pattern: 'sam@orders.example.test' }], onlyUserId: null,
  knownOrders: () => new Set([ORDER]), shippingRules: () => [], now: NOW, ...over,
});

test('a held no-reason refund for a known order queues one page read, and stays held', () => {
  const plan = planAutoImport([refundEmail()], ctx());
  assert.deepEqual(plan.refundChecks, [{ id: 'm:r', userId: 1, order: ORDER }]);
  assert.equal(plan.held.length, 1);
  assert.equal(plan.refundDone.length, 0);
});

test('an order the page read marked cancelled: the held refund counts as applied', () => {
  const plan = planAutoImport([refundEmail()], ctx({ cancelledOrders: () => new Set([ORDER]) }));
  assert.deepEqual(plan.refundDone, ['m:r']);
  assert.equal(plan.held.length, 0);
  assert.equal(plan.refundChecks.length, 0);
});

test('an order the tracker does not know queues no read', () => {
  const plan = planAutoImport([refundEmail()], ctx({ knownOrders: () => new Set() }));
  assert.equal(plan.refundChecks.length, 0);
  assert.equal(plan.held.length, 1);
});

test('one read per order per day: none the second time', () => {
  const first = planRefundChecks([ORDER, ORDER], [], new Date(NOW));
  assert.deepEqual(first, [ORDER]);
  const history = [{ createdAt: new Date(NOW), orderNumbers: first }];
  assert.deepEqual(planRefundChecks([ORDER], history, new Date(NOW + 60 * 60 * 1000)), []);
  assert.deepEqual(planRefundChecks([ORDER], history, new Date(NOW + 25 * 60 * 60 * 1000)), [ORDER]);
});

test('only refund-check commands count as history', () => {
  assert.deepEqual(refundCheckOrdersOf(JSON.stringify({ orderNumbers: [ORDER], userId: 1, purpose: REFUND_CHECK_PURPOSE })), [ORDER]);
  assert.deepEqual(refundCheckOrdersOf(JSON.stringify({ orderNumbers: [ORDER], userId: 1 })), []);
  assert.deepEqual(refundCheckOrdersOf('nope'), []);
});

test('the return pickup subjects are not refund emails', () => {
  assert.notEqual(emailKind('Return pickup confirmation for your Walmart.com order'), 'refund');
  assert.notEqual(emailKind('Reminder: Your return will be picked up tomorrow'), 'refund');
});

import { cancelledOnlyNumbers } from './emailAutoImportPlan.ts';

test('a number shared by a cancelled order and a live one is not cancelled: its no-reason refund stays held', () => {
  const orders = [
    { userId: 1, orderNumber: ORDER, cancelled: true },
    { userId: 1, orderNumber: ORDER, cancelled: false },
    { userId: 1, orderNumber: '200099999999999', cancelled: true },
    { userId: 2, orderNumber: ORDER, cancelled: true },
  ];
  const by = cancelledOnlyNumbers(orders);
  assert.equal(by.get(1)?.has(ORDER), false);
  assert.equal(by.get(1)?.has('200099999999999'), true, 'a number with only cancelled orders still counts');
  assert.equal(by.get(2)?.has(ORDER), true, 'another user is unaffected');
  const plan = planAutoImport([refundEmail()], ctx({ cancelledOrders: uid => by.get(uid) ?? new Set() }));
  assert.equal(plan.refundDone.length, 0, 'not applied');
  assert.deepEqual(plan.refundChecks, [{ id: 'm:r', userId: 1, order: ORDER }]);
  assert.equal(plan.held.length, 1);
});

test('short-count reads: once a day per order, only that purpose counts', () => {
  const at = new Date(NOW);
  const payload = (purpose: string) => JSON.stringify({ orderNumbers: [ORDER], purpose });
  assert.deepEqual(refundCheckOrdersOf(payload(SHORT_COUNT_PURPOSE), SHORT_COUNT_PURPOSE), [ORDER]);
  assert.deepEqual(refundCheckOrdersOf(payload(REFUND_CHECK_PURPOSE), SHORT_COUNT_PURPOSE), []);
  const sent = [{ createdAt: new Date(NOW - 3_600_000), orderNumbers: [ORDER] }];
  assert.deepEqual(planRefundChecks([ORDER, '100000000000001'], sent, at), ['100000000000001']);
  assert.deepEqual(planRefundChecks([ORDER], [{ createdAt: new Date(NOW - 25 * 3_600_000), orderNumbers: [ORDER] }], at), [ORDER]);
});
