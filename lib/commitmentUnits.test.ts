import test from 'node:test';
import assert from 'node:assert/strict';
import { countedByLink, overLinkedCommitments, orderOverLink, ordersOverLink, committedValue, overLinkPaidPayout, type LinkUnits } from './commitmentUnits.ts';
import { paymentStatus } from './paymentStatus.ts';
import { finalShortPay } from './bgShortPaid.ts';

// Order 10: nine units on three commitments, three each; commitment 3 only holds two.
const links: LinkUnits[] = [
  { id: 1, orderId: 10, commitmentId: 1, quantity: 3 },
  { id: 2, orderId: 10, commitmentId: 2, quantity: 3 },
  { id: 3, orderId: 10, commitmentId: 3, quantity: 3 },
];
const counts = new Map([[1, 3], [2, 3], [3, 2]]);

test('a link counts only the units its commitment can still give', () => {
  assert.deepEqual([...countedByLink(links, counts)], [[1, 3], [2, 3], [3, 2]]);
});

test('links claim units in id order across orders', () => {
  const two = [...links, { id: 4, orderId: 11, commitmentId: 1, quantity: 2 }];
  const m = countedByLink(two, new Map([[1, 4], [2, 3], [3, 3]]));
  assert.equal(m.get(1), 3);
  assert.equal(m.get(4), 1); // only one unit left
});

test('over-linked commitments are listed, exact fits are not', () => {
  assert.deepEqual(overLinkedCommitments(links, counts), [{ commitmentId: 3, count: 2, linked: 3 }]);
  assert.deepEqual(overLinkedCommitments(links, new Map([[1, 3], [2, 3], [3, 3]])), []);
});

test('an order shows "9 units, 8 committed"; a clean order shows nothing', () => {
  assert.deepEqual(orderOverLink(10, links, counts), { linked: 9, committed: 8 });
  assert.equal(orderOverLink(10, links, new Map([[1, 3], [2, 3], [3, 3]])), null);
  assert.equal(orderOverLink(99, links, counts), null);
});

test('a short pay on an over-linked order is not reported as short', () => {
  const base = { fullyCredited: true, trulyPaid: 894.94, inBalance: 894.94, expected: 899.91 };
  assert.equal(finalShortPay(base), 4.97);
  assert.equal(finalShortPay({ ...base, overLinked: true }), null);
});

// 9 units linked to three $99.99 commitments that hold 3 + 3 + 2 = 8.
const nine: LinkUnits[] = [
  { id: 1, orderId: 7, commitmentId: 1, quantity: 3 }, { id: 2, orderId: 7, commitmentId: 2, quantity: 3 }, { id: 3, orderId: 7, commitmentId: 3, quantity: 3 },
];
const nineCounts = new Map([[1, 3], [2, 3], [3, 2]]);
const ninePrice = new Map([[1, 99.99], [2, 99.99], [3, 99.99]]);
const orderRow = (expected: number, paid: number | null, synced: boolean) => ({
  lost: false, cancelled: false, salePriceSynced: synced, salePrice: expected, bgPaidAmount: paid, bgExpectedPayout: expected,
  bgCredited: true, bfmrStatus: null, overdueAt: null, buyer: null,
}) as unknown as Parameters<typeof paymentStatus>[0];

const OK = { fullyCredited: true, handEdited: false };

test('over-link paid in full at BG\'s price: the paid amount is the payout, and the order reads paid', () => {
  const over = orderOverLink(7, nine, nineCounts);
  assert.deepEqual(over, { linked: 9, committed: 8 });
  const value = committedValue(7, nine, nineCounts, ninePrice);
  assert.ok(Math.abs(value - 799.92) < 0.001);
  const payout = overLinkPaidPayout(over, 894.94, value, OK);
  assert.equal(payout, 894.94);
  assert.equal(paymentStatus(orderRow(899.91, 894.94, false)), 'partial');
  assert.equal(paymentStatus(orderRow(payout!, 894.94, false)), 'paid');
});

test('an over-linked order paid less than the committed value stays as it is', () => {
  const value = committedValue(7, nine, nineCounts, ninePrice);
  assert.equal(overLinkPaidPayout(orderOverLink(7, nine, nineCounts), 700, value, OK), null);
  assert.equal(overLinkPaidPayout(orderOverLink(7, nine, nineCounts), null, value, OK), null);
});

test('an order with no over-link is unchanged: a short pay stays short', () => {
  const clean: LinkUnits[] = [{ id: 1, orderId: 7, commitmentId: 1, quantity: 3 }];
  const counts = new Map([[1, 3]]);
  assert.equal(orderOverLink(7, clean, counts), null);
  assert.equal(overLinkPaidPayout(orderOverLink(7, clean, counts), 250, committedValue(7, clean, counts, new Map([[1, 99.99]])), OK), null);
  assert.notEqual(paymentStatus(orderRow(299.97, 250, false)), 'paid');
});

test('paid exactly the committed value, or within a cent above it: the extra unit got nothing, stays partial', () => {
  const over = orderOverLink(7, nine, nineCounts);
  const value = committedValue(7, nine, nineCounts, ninePrice);
  assert.equal(overLinkPaidPayout(over, value, value, OK), null);
  assert.equal(overLinkPaidPayout(over, value + 0.01, value, OK), null);
  assert.equal(overLinkPaidPayout(over, 894.94, value, OK), 894.94);
});

test('more than one unit over-linked: BG still owes the rest, so the payout is not adopted', () => {
  const ten: LinkUnits[] = [{ id: 1, orderId: 7, commitmentId: 1, quantity: 10 }];
  const tenCounts = new Map([[1, 8]]);
  const over = orderOverLink(7, ten, tenCounts);
  assert.deepEqual(over, { linked: 10, committed: 8 });
  const value = committedValue(7, ten, tenCounts, ninePrice);
  assert.equal(overLinkPaidPayout(over, 894.94, value, OK), null);
});

test('part-credited shipments: a unit or commission paid later is not written off', () => {
  const over = orderOverLink(7, nine, nineCounts);
  const value = committedValue(7, nine, nineCounts, ninePrice);
  assert.equal(overLinkPaidPayout(over, 894.94, value, { fullyCredited: false, handEdited: false }), null);
});

test('a hand-edited payout or sale price is never overwritten by the over-link adoption', () => {
  const over = orderOverLink(7, nine, nineCounts);
  const value = committedValue(7, nine, nineCounts, ninePrice);
  assert.equal(overLinkPaidPayout(over, 894.94, value, { fullyCredited: true, handEdited: true }), null);
});

test('ordersOverLink gives every order the answer orderOverLink gives it', () => {
  const links: LinkUnits[] = [...Array(60)].map((_, i) => ({ id: i + 1, orderId: 100 + (i % 20), commitmentId: 1 + (i % 7), quantity: 1 + (i % 3) }));
  const counts = new Map([1, 2, 3, 4, 5, 6].map(id => [id, id * 3])); // commitment 7 has no known count
  const all = ordersOverLink(links, counts);
  assert.ok(all.size > 0 && all.size < 20);
  for (let id = 100; id < 121; id++) assert.deepEqual(all.get(id) ?? null, orderOverLink(id, links, counts));
});
